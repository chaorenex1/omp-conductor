import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { exportNative } from '../src/native-git.ts';
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from '@oh-my-pi/pi-coding-agent';
import * as zod from '@oh-my-pi/omptype/zod';
import conductor from '../src/index.ts';
import { openStore } from '../src/store.ts';
import { observeIsolation } from '../src/isolation.ts';

const cleanup: (() => void)[] = [];
beforeEach(() => {
  const previous = process.env.OMP_CONDUCTOR_MODE;
  process.env.OMP_CONDUCTOR_MODE = 'local';
  cleanup.push(() => {
    if (previous === undefined) delete process.env.OMP_CONDUCTOR_MODE;
    else process.env.OMP_CONDUCTOR_MODE = previous;
  });
});
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

function project() {
  const cwd = mkdtempSync(join(tmpdir(), 'conductor-runtime-'));
  const store = openStore(cwd);
  cleanup.push(() => { store.close(); rmSync(cwd, { recursive: true, force: true }); });
  return { cwd, store };
}

// Exercise the extension boundary on independent SQLite handles. Only the OMP
// host callbacks are supplied here; tests/live.ts also runs a native task tree.
async function session(cwd: string, id: string, sessionId: string, parentId?: string, name = 'task') {
  let enabled = ['task', 'read', 'edit', 'write', 'todo', 'bash', 'board', 'team_todo', 'handoff', 'group', 'ticket', 'wait', 'lsp'];
  const events = new Map<string, ((event: object, ctx: ExtensionContext) => {block?: boolean} | undefined)[]>();
  const tools = new Map<string, ToolDefinition<zod.ZodLikeSchema<unknown>>>();
  const native: Record<string, unknown>[] = [];
  const ctx = {
    cwd, agent: { id, parentId, name, depth: parentId ? id.split('.').length : 0, kind: parentId ? 'sub' : 'main' },
    sessionManager: { getSessionId: () => sessionId }, ui: { setStatus() {} }, getAsyncJobSnapshot: () => null,
    invokeTool: async (params: Record<string, unknown>) => {
      native.push(params);
      return { content: [{ type: 'text', text: 'delivered' }], details: { async: { jobId: id } } };
    },
  } as unknown as ExtensionContext;
  conductor({ zod, registerCommand() {}, sendMessage() {},
    registerTool(tool: ToolDefinition<zod.ZodLikeSchema<unknown>>) { tools.set(tool.name, tool); },
    on(type: string, handler: never) { if (!events.has(type)) events.set(type, []); events.get(type)!.push(handler); },
    getAllTools: () => [{ name: 'task', description: '# Available Agents\n- `task`: general\n- `reviewer`: review' }],
    getActiveTools: () => enabled, setActiveTools: async (names: string[]) => { enabled = names; },
  } as unknown as ExtensionAPI);
  function emit(type: string, e: object = {}) { return events.get(type)?.map(fn => fn(e, ctx)) ?? []; }
  cleanup.push(() => { emit('session_shutdown'); });
  await Promise.all(emit('session_start'));
  return {
    enabled, native,
    async nativeEdit(input: string, change: () => void) {
      const event = { toolName: 'edit', input: { input }, toolCallId: 'edit-1' };
      if (emit('tool_call', event).some(r => r?.block)) throw new Error('blocked by policy');
      if (tools.has('edit')) throw new Error('expected native edit');
      change();
      emit('tool_result', { ...event, isError: false });
      await Promise.all(emit('turn_end'));
    },
    mayCall(toolName: string, input: Record<string, unknown>) {
      return !emit('tool_call', { toolName, input }).some(r => r?.block);
    },
    maySpawn(spawnKey: string, agent: string, invocationKind = 'task') {
      return !emit('before_subagent_spawn', { agent, spawnKey, invocationKind }).some(r => r?.block);
    },
    async call(toolName: string, input: Record<string, unknown>) {
      const event = { toolName, input };
      if (emit('tool_call', event).some(result => result?.block)) throw new Error('blocked by policy');
      const tool = tools.get(toolName);
      if (!tool) throw new Error(`Not registered: ${toolName}`);
      return (await tool.execute('call', tool.parameters.parse(input), undefined, undefined, ctx)).details;
    },
    feedback(to: string, content: string, isError = false) {
      const event = { toolName: 'write', input: { path: `agent://${to}`, content }, isError };
      if (emit('tool_call', event).some(result => result?.block)) throw new Error('blocked by policy');
      emit('tool_result', event);
    },
  };
}

const spec = { title: '检查接口', role: 'task', reviewer: 'reviewer', taskSummary: 'CheckApi', reviewSummary: 'ReviewApi',
  brief: '检查接口', criteria: ['有依据'], access: 'inspect', resources: [], depends: [] };

test('native identities bind one coordinator, route feedback and require separate evidence and plans', async () => {
  const { cwd, store } = project();
  const main = await session(cwd, 'Main', 'root');
  expect(main.enabled).toContain('todo');
  expect(main.enabled).not.toContain('ticket');
  await main.call('task', { goal: '检查接口' });
  const { member } = store.view().coordinator!;
  expect(main.maySpawn(member, 'task')).toBe(true);
  expect(main.maySpawn(member, 'task', 'eval')).toBe(false);
  expect(main.maySpawn(member, 'reviewer')).toBe(false);
  const stranger = await session(cwd, 'Main', 'other');
  expect(stranger.maySpawn(member, 'task')).toBe(false);
  expect(() => stranger.feedback(member, 'wrong project')).toThrow();
  await expect(stranger.call('task', { resume: true })).rejects.toThrow(/已有协调者/);
  const impostor = await session(cwd, 'Task-Wrong', 'child', 'Main');
  await expect(impostor.call('board', {})).rejects.toThrow(/blocked/);
  const lead = await session(cwd, member, 'child', 'Main');
  expect(main.maySpawn(member, 'task')).toBe(false);
  await expect(lead.call('write', { path: 'a.ts', content: 'oops' })).rejects.toThrow(/blocked/);
  await lead.call('team_todo', { op: 'init', items: ['分配', '验收'] });
  await lead.call('ticket', { action: 'create', spec });
  const id = store.view().tickets[0].id;
  await lead.call('task', { ids: [id] });
  const worker = store.view().tickets[0].active!.member;
  expect(worker).toBe(`${member}.Task-CheckApi`);
  expect(lead.native[0].tasks).toMatchObject([{ agent: 'task', name: 'Task-CheckApi' }]);
  expect(lead.maySpawn(worker, 'task')).toBe(true);
  expect(lead.maySpawn(worker, 'reviewer')).toBe(false);
  const expert = await session(cwd, worker, 'worker', member);
  expect(expert.maySpawn('Grandchild', 'task')).toBe(false);
  expect(expert.enabled).not.toContain('task');
  expect(expert.enabled).not.toContain('todo');
  await expect(expert.call('read', { path: 'api.ts' })).rejects.toThrow(/blocked/);
  await expert.call('team_todo', { op: 'init', items: ['检查接口'] });
  main.feedback(member, '未送达', true);
  main.feedback(member, '增加异常检查');
  expect(store.view().messages?.map(m => m.text)).toEqual(['增加异常检查']);
  main.feedback(member, '补充兼容性结论');
  const [a, b] = store.view().messages!.map(m => m.feedbackId!);
  expect(a).not.toBe(b);
  await lead.call('project', { action: 'decide', text: '增加异常检查，纳入复验', feedbackIds: [a] });
  await lead.call('write', { member: worker, message: '请检查异常' });
  await expert.call('team_todo', { op: 'append', items: ['检查异常'] });
  const report = { outcome: 'submit', summary: '正常与异常已检查', evidence: ['api.ts:29'] };
  await expect(expert.call('handoff', report)).rejects.toThrow(/尚未结束/);
  await expert.call('team_todo', { op: 'done', task: ['检查接口', '检查异常'] });
  await expert.call('handoff', report);
  await expect(expert.call('team_todo', { op: 'view' })).rejects.toThrow(/blocked/);
  expect(store.view().messages?.[0].followUp).toBeUndefined();
  await lead.call('write', { member: 'Main', kind: 'progress', message: '异常检查已交件，尚待审阅', feedbackIds: [a] });
  expect(lead.native.at(-1)?.path).toBe('agent://Main?progress');
  expect(store.view().messages?.[0]).toMatchObject({ decision: 0, followUp: 3 });
  expect(store.view().messages?.[1].decision).toBeUndefined();
  await lead.call('write', { member: 'Main', kind: 'question', message: '是否补充范围？' });
  expect(lead.native.at(-1)?.path).toBe('agent://Main');
  expect(store.view().messages?.map(m => m.kind)).toEqual(['feedback', 'feedback', 'peer', 'progress', 'question']);
  await lead.call('task', { ids: [id] });
  const reviewer = store.view().tickets[0].active!.member;
  const review = await session(cwd, reviewer, 'review', member, 'reviewer');
  await review.call('team_todo', { op: 'init', items: ['审阅'] });
  await review.call('team_todo', { op: 'done', task: '审阅' });
  await review.call('handoff', { ...report, outcome: 'pass' });
  await expect(lead.call('project', { action: 'finish' })).rejects.toThrow(/尚未结束/);
  await lead.call('team_todo', { op: 'done', task: ['分配', '验收'] });
  await expect(lead.call('project', { action: 'finish' })).rejects.toThrow(`意见 #${b}`);
  const follow = { member: 'Main', kind: 'progress', message: '兼容性无法从当前材料确认', feedbackIds: [b] };
  await expect(lead.call('write', follow)).rejects.toThrow(/先记录/);
  await lead.call('project', { action: 'decide', text: '兼容性无足够依据，说明限制', feedbackIds: [b] });
  await lead.call('write', { member: 'Main', kind: 'progress', message: '审阅结束' });
  await expect(lead.call('project', { action: 'finish' })).rejects.toThrow(`意见 #${b}`);
  await lead.call('write', follow);
  expect(store.view().messages?.[1]).toMatchObject({ feedbackId: b, decision: 1, followUp: 6 });
  await lead.call('project', { action: 'finish' });
  expect(store.view()).toMatchObject({ closed: true, todos: [{ member }, { member: worker }, { member: reviewer }] });
  expect(() => main.feedback(member, 'too late')).toThrow();
});

test('restoring an unfinished legacy goal never treats an unscoped progress message as resolving both requests', () => {
  const { cwd, store } = project();
  store.start('恢复反馈');
  const { member } = store.claimCoordinator('root', 'Main');
  store.connectCoordinator(member, 'lead');
  const legacy = new Database(join(cwd, '.omp', 'conductor', 'state.db'));
  try {
    const board = store.view();
    const feedback = { from: 'Main', to: member, kind: 'feedback' as const, at: 1, decision: 0, followUp: 2 };
    board.decisions.push('旧版决策');
    board.messages = [{ ...feedback, text: 'A' }, { ...feedback, text: 'B' },
      { from: member, to: 'Main', kind: 'progress', at: 2, text: '旧版汇报' }];
    legacy.query('UPDATE goals SET snapshot = ?').run(JSON.stringify({ board }));
  } finally { legacy.close(); }
  const restored = openStore(cwd);
  cleanup.push(() => restored.close());
  expect(restored.view().messages?.map(m => m.feedbackId)).toEqual([1, 2, undefined]);
  expect(() => restored.decide('无效批次', [1, 3])).toThrow(/找不到/);
  expect(restored.view().decisions).toEqual(['旧版决策']);
  restored.decide('仅处理 A', [1]);
  restored.message({ from: member, to: 'Main', kind: 'progress', at: 3, text: 'A 完成' }, [1]);
  const [first, second] = store.view().messages!;
  expect(first.followUp).toBe(3);
  expect(second.decision).toBeUndefined();
  expect(second.followUp).toBeUndefined();
});

test('an interrupted session cannot take over another coordinator or reuse its worker locks', () => {
  const { cwd, store } = project();
  store.start('第一次');
  const { member } = store.claimCoordinator('root', 'Main');
  store.connectCoordinator(member, 'child');
  const id = store.create({ ...spec, access: 'produce', resources: ['api.ts'] });
  const [first] = store.reserve([id], 'child');
  store.updateTodo(first.member, p => { p.list = [{ phase: '检查', items: [{ task: '接口', status: 'in_progress' }] }]; });
  store.pause(true);
  const other = openStore(cwd);
  cleanup.push(() => other.close());
  expect(() => other.connectCoordinator(member, 'other')).toThrow();
  expect(() => other.stopCoordinator(member, 'session ended')).toThrow(/在途/);
  other.interrupt(first.member, '已核实成员停止');
  other.stopCoordinator(member, '已核实协调者停止');
  const next = other.claimCoordinator('another root', 'Main');
  other.connectCoordinator(next.member, 'new child');
  other.unblock(id, '重派');
  expect(() => other.reserve([id], 'new child')).toThrow(/暂停/);
  other.pause(false);
  expect(() => store.reserve([id], 'child')).toThrow(/当前协调者/);
  const [replacement] = other.reserve([id], 'new child');
  expect(replacement.member).not.toBe(first.member);
  expect(store.view().todos?.[0].member).toBe(first.member);
  expect(store.addReport({ key: 'running:stale', at: 1, urgent: false, text: '过期' }, member)).toBe(false);
});

test.each(['isolated', 'local'])('a %s team cannot resume with the opposite isolation setting', async original => {
  const { cwd, store } = project();
  store.start('未完成的项目', original === 'isolated' ? {
    backend: 'native', project: 'native-test', main: 'a'.repeat(40), head: 'a'.repeat(40),
    root: cwd, repo: join(cwd, 'versions.git'), branch: 'main',
  } : undefined);
  process.env.OMP_CONDUCTOR_MODE = original === 'isolated' ? 'local' : 'isolated';
  const main = await session(cwd, 'Main', 'root');
  await expect(main.call('task', { resume: true })).rejects.toThrow(/task.isolation.enabled/);
  expect(main.native).toEqual([]);
  expect(store.view().coordinator).toBeUndefined();
});

test('native groups publish only audited checkpoints, not the OMP exit tree, and keep the original unchanged', async () => {
  const { cwd, store } = project();
  const sandbox = mkdtempSync(join(tmpdir(), 'conductor-isolated-'));
  const previousRoot = process.env.OMP_CONDUCTOR_ROOT;
  process.env.OMP_CONDUCTOR_ROOT = cwd;
  process.env.OMP_CONDUCTOR_MODE = 'isolated';
  cleanup.push(() => {
    if (previousRoot === undefined) delete process.env.OMP_CONDUCTOR_ROOT;
    else process.env.OMP_CONDUCTOR_ROOT = previousRoot;
    rmSync(sandbox, { recursive: true, force: true });
  });
  function isolated(member: string) {
    const base = join(sandbox, `t${crypto.randomUUID().replaceAll('-', '').slice(0, 9)}`);
    const path = join(base, 'm');
    mkdirSync(path, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: path });
    writeFileSync(join(base, '.omp-isolation-owner.json'), JSON.stringify({ id: member, pid: process.pid }));
    return path;
  }
  writeFileSync(join(cwd, 'api.ts'), 'before\n');
  const main = await session(cwd, 'Main', 'root');
  await main.call('task', { goal: 'native edit' });
  const state = store.view();
  const repo = state.native!.repo;
  cleanup.push(() => rmSync(dirname(repo), { recursive: true, force: true }));
  expect(state.native!.isolation).not.toHaveProperty('actualBackend');
  const lead = await session(cwd, state.coordinator!.member, 'coord', 'Main');
  await lead.call('group', { action: 'create', name: 'api' });
  await lead.call('ticket', { action: 'create', spec: { ...spec, group: 'api', access: 'produce', resources: ['api.ts'] } });
  const id = store.view().tickets[0].id;
  async function dispatch(target: string, phase: string) {
    await lead.call('task', { ids: [target] });
    const board = store.view();
    const proxy = board.native!.groups![0].lease!.member;
    const expert = board.tickets[0].active!;
    expect(lead.maySpawn(proxy, 'task')).toBe(true);
    expect(lead.maySpawn(expert.member, expert.role)).toBe(false);
    const path = isolated(proxy);
    observeIsolation(path, proxy, { requestedBackend: 'rcopy', actualBackend: 'rcopy', fellBack: false, fallbackReason: null });
    const group = await session(path, proxy, `proxy-${phase}`, state.coordinator!.member);
    expect(group.enabled).not.toContain('edit');
    await group.call('task', {});
    expect(group.maySpawn(expert.member, expert.role)).toBe(true);
    await expect(group.call('task', {})).rejects.toThrow();
    const dir = phase === 'work' ? path : isolated(expert.member);
    if (phase === 'review') observeIsolation(dir, expert.member, {
      requestedBackend: 'projfs', actualBackend: 'rcopy', fellBack: true, fallbackReason: 'ProjFS unavailable',
    });
    const worker = await session(dir, expert.member, `worker-${phase}`, proxy, expert.role);
    expect(worker.enabled).not.toContain('task');
    expect(await worker.call('team_todo', { op: 'view', member: expert.member })).toMatchObject({
      plans: [{ member: expert.member, phase, ticket: id }],
    });
    await expect(worker.call('team_todo', { op: 'done', phase })).rejects.toThrow(/blocked/);
    await expect(lead.call('team_todo', { op: 'init', items: ['unexpected'] })).rejects.toThrow(/blocked/);
    expect(worker.mayCall('lsp', { action: 'hover' })).toBe(true);
    if (phase !== 'work') await expect(worker.call('lsp', { action: 'rename' })).rejects.toThrow(/blocked/);
    await expect(worker.call('ast_edit', { paths: ['api.ts', 'private.ts'] })).rejects.toThrow(/blocked/);
    expect(worker.enabled.includes('edit')).toBe(phase === 'work');
    expect(existsSync(join(dir, '.omp/conductor/state.db'))).toBe(false);
    return { worker, dir };
  }
  const { worker, dir } = await dispatch(id, 'work');
  const file = join(dir, 'api.ts');
  const patch = '@@:open api.ts\n@@:find\nbefore\n@@:rep\nafter';
  await expect(worker.nativeEdit(patch + '\n@@:open other.ts\n@@:find\nx\n@@:rep\ny', () => { throw new Error('unexpected'); })).rejects.toThrow(/blocked/);
  await worker.nativeEdit(patch, () => writeFileSync(file, 'after\n'));
  const checkpoint = store.view().native!.groups![0].revision!.head;
  expect(checkpoint).not.toBe(state.native!.head);
  const outside = join(dir, 'outside');
  writeFileSync(outside, 'unclaimed\n');
  const report = { outcome: 'submit', summary: 'changed API', evidence: ['api.ts:1'] };
  await expect(worker.call('handoff', report)).rejects.toThrow(/漂移|未认领/);
  rmSync(outside);
  await worker.call('handoff', report);
  writeFileSync(file, 'drift after handoff\n');
  for (const phase of ['review', 'verify']) {
    const acceptance = await dispatch('api', phase);
    const copy = join(acceptance.dir, 'api.ts');
    expect(readFileSync(copy, 'utf8')).toBe('after\n');
    writeFileSync(copy, 'tampered\n');
    await expect(acceptance.worker.call('handoff', { ...report, outcome: 'pass' })).rejects.toThrow(/偏离/);
    writeFileSync(copy, 'after\n');
    await acceptance.worker.call('handoff', { ...report, outcome: 'pass' });
  }
  await lead.call('project', { action: 'finish' });
  const result = store.view();
  expect(result.closed).toBe(true);
  expect(result.native!.groups![0].frozen!.head).toBe(checkpoint);
  const history = result.tickets[0].history;
  expect(result.native!.groups![0].previousLeases?.map(l => l.isolation?.actualBackend)).toEqual(['rcopy', 'rcopy']);
  expect(history[0].isolation).toBeUndefined(); // Inherited; not a second workspace.
  expect(history[1].isolation).toMatchObject({ actualBackend: 'rcopy', fellBack: true, fallbackReason: 'ProjFS unavailable' });
  expect(history[2].isolation).toBeUndefined(); // Never infer a missing receipt from the proxy.
  const output = join(sandbox, 'delivery');
  mkdirSync(output);
  await exportNative(result.native!, output);
  expect(readFileSync(join(output, 'api.ts'), 'utf8')).toBe('after\n');
  expect(readFileSync(join(cwd, 'api.ts'), 'utf8')).toBe('before\n');
}, 30000);
