import { afterEach, expect, test } from 'bun:test';
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from '@oh-my-pi/pi-coding-agent';
import * as zod from '@oh-my-pi/omptype/zod';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Spec, Store } from '../src/model.ts';
import { openStore } from '../src/store.ts';
import { assertPlanComplete, registerTeamTodo } from '../src/team-todo.ts';

const roots: string[] = [];
const handles = new Set<Store>();

afterEach(() => {
  for (const store of handles) store.close();
  handles.clear();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const spec: Spec = {
  title: '检查登录流程', brief: '记录验证结果', role: 'task', reviewer: 'reviewer',
  taskSummary: 'CheckLogin', reviewSummary: 'ReviewLogin', access: 'inspect',
  criteria: ['有可核实结果'], resources: [], depends: [],
};

const head = 'a'.repeat(40);

function temporaryRoot() {
  const root = mkdtempSync(join(tmpdir(), 'conductor-todo-'));
  roots.push(root);
  return root;
}

function workspace(native = false) {
  const root = temporaryRoot();
  let store = openStore(root);
  handles.add(store);
  store.start('检查项目', native ? {
    backend: 'native', project: 'native-todo', root, repo: temporaryRoot(), main: head, branch: 'integration', head,
  } : undefined);
  let tool!: ToolDefinition<zod.ZodLikeSchema<unknown>>;
  registerTeamTodo({ zod, registerTool: (definition: typeof tool) => { tool = definition; } } as unknown as ExtensionAPI,
    cwd => {
      if (cwd !== root) throw new Error('Unknown project');
      return store;
    });
  return {
    get store() { return store; },
    restart() {
      store.close();
      handles.delete(store);
      store = openStore(root);
      handles.add(store);
    },
    async call(member: string, input: unknown, kind: 'main' | 'sub' = 'sub') {
      const ctx = { cwd: root, agent: { id: member, name: 'task', depth: 2, kind } } as ExtensionContext;
      return (await tool.execute('todo-call', tool.parameters.parse(input), undefined, undefined, ctx)).details;
    },
  };
}

test('strict providers can send unused fields without setting write filters or masking task targets', async () => {
  const { store, call } = workspace();
  const { member } = store.claimCoordinator('root', 'Main');
  store.connectCoordinator(member, 'child');
  const empty = { member: null, group: null, ticket: null, list: null, reason: null, task: null, phase: null };
  await call(member, { ...empty, op: 'init', items: ['组队', '验收'] });
  await call(member, { ...empty, op: 'done', items: ['组队'], task: [], member: '', group: '', ticket: '' });
  expect(await call(member, { ...empty, op: 'view', items: null })).toMatchObject({
    plans: [{ member, list: [{ phase: 'Tasks', items: [{ status: 'completed' }, { status: 'in_progress' }] }] }],
  });
  await expect(call(member, { ...empty, op: 'done', task: '验收', member: '另一成员' })).rejects.toThrow(/只能修改自己/);
});

test('invalid or blocked items cannot be completed and failed batches do not commit partly', async () => {
  const { store, call } = workspace();
  const ticket = store.create(spec);
  const [{ member }] = store.reserve([ticket], 'coordinator-session');
  expect(() => assertPlanComplete(store.view(), member)).toThrow(/尚无有效/);
  await expect(call(member, { op: 'init', items: [] })).rejects.toThrow(/非空/);
  await expect(call(member, { op: 'init', list: [
    { phase: '调查', items: ['检查配置'] }, { phase: '验证', items: ['检查配置'] },
  ] })).rejects.toThrow(/重复/);
  expect(await call(member, { op: 'view' })).toEqual({ plans: [] });

  await call(member, { op: 'init', list: [
    { phase: '调查', items: ['检查配置'] }, { phase: '验证', items: ['验证结果'] },
  ] });
  await expect(call(member, { op: 'done', task: ['检查配置', '不存在'] })).rejects.toThrow(/不存在/);
  expect(store.view().todos?.[0].list[0].items[0].status).toBe('in_progress');
  await expect(call(member, { op: 'block', task: '检查配置', reason: '  ' })).rejects.toThrow(/阻塞原因/);
  await call(member, { op: 'block', task: '检查配置', reason: '等待配置' });
  await call(member, { op: 'done', task: '验证结果' });
  await expect(call(member, { op: 'done', task: '检查配置' })).rejects.toThrow(/恢复/);
  await expect(call(member, { op: 'init', items: ['改写计划'] })).rejects.toThrow(/已有/);
  expect(() => assertPlanComplete(store.view(), member)).toThrow(/等待配置/);

  await call(member, { op: 'start', task: '检查配置' });
  const plan = await call(member, { op: 'done', items: ['检查配置'] });
  expect(plan).toMatchObject({ member, ticket, phase: 'work', list: [
    { phase: '调查', items: [{ task: '检查配置', status: 'completed' }] },
    { phase: '验证', items: [{ task: '验证结果', status: 'completed' }] },
  ] });
  expect(store.view().todos?.[0].list[0].items[0].reason).toBeUndefined();
  assertPlanComplete(store.view(), member);
});

test('append follows the active phase and abandoned items remain distinct from completed items', async () => {
  const { store, call } = workspace();
  const [{ member }] = store.reserve([store.create(spec)], 'coordinator-session');
  await call(member, { op: 'init', items: ['误录'] });
  await call(member, { op: 'rm', task: '误录' });
  expect(() => assertPlanComplete(store.view(), member)).toThrow(/尚无有效/);
  await call(member, { op: 'append', items: ['验证结果'] });
  await call(member, { op: 'append', phase: '补充', items: ['旧方案'] });
  await call(member, { op: 'append', items: ['保留证据'] });
  await call(member, { op: 'start', task: '旧方案' });
  await call(member, { op: 'drop', phase: '补充', reason: '未采用的方案' });
  await expect(call(member, { op: 'done', task: '旧方案' })).rejects.toThrow();
  expect(await call(member, { op: 'done', phase: 'Tasks' })).toMatchObject({ list: [
    { phase: 'Tasks', items: [{ task: '验证结果', status: 'completed' }, { task: '保留证据', status: 'completed' }] },
    { phase: '补充', items: [{ task: '旧方案', status: 'abandoned', reason: '未采用的方案' }] },
  ] });
  assertPlanComplete(store.view(), member);
});

test('native workers can filter automatic checkpoints across groups but cannot write them', async () => {
  const { store, call } = workspace(true);
  const coordinator = store.claimCoordinator('main-session', 'Main');
  const session = 'coordinator-session';
  store.connectCoordinator(coordinator.member, session);
  store.group('auth');
  store.group('ui');
  const auth = store.create({ ...spec, group: 'auth' });
  const ui = store.create({ ...spec, group: 'ui', taskSummary: 'CheckUI' });
  const [alice, bob] = store.reserve([auth, ui], session);
  for (const assignment of [alice, bob]) {
    const group = store.view().native!.groups!.find(g => g.name === assignment.group)!;
    const sid = `${group.name}-group`;
    store.bind(assignment.member, { branch: group.name, base: head, head });
    const lease = store.attachGroup(group.lease!.member, session, sid, temporaryRoot(), process.pid);
    store.startBatch(lease.member, sid);
    store.bindExpert(assignment.member, sid, `${group.name}-worker`, lease.cwd!);
  }

  expect(await call(bob.member, { op: 'view' })).toMatchObject({ plans: [
    { member: alice.member, ticket: auth, group: 'auth' }, { member: bob.member, ticket: ui, group: 'ui' },
  ] });
  expect(await call(bob.member, { op: 'view', group: 'auth', ticket: auth, member: alice.member })).toMatchObject({ plans: [
    { member: alice.member, list: [{ items: [{ task: '提交工单证据', status: 'in_progress' }] }] },
  ] });
  expect(await call(bob.member, { op: 'view', group: 'ui', ticket: auth })).toEqual({ plans: [] });
  await expect(call(bob.member, { op: 'done', member: alice.member, task: '提交工单证据' })).rejects.toThrow(/只能修改自己/);
  await expect(call(bob.member, { op: 'done', task: '提交工单证据' })).rejects.toThrow(/不能手动修改/);
  await expect(call('NotAssigned', { op: 'view' })).rejects.toThrow(/未获/);
  await expect(call(alice.member, { op: 'view' }, 'main')).rejects.toThrow(/仅项目协调者/);
  expect(store.view().todos?.[1].list[0].items[0].status).toBe('in_progress');

  const other = workspace();
  const [outside] = other.store.reserve([other.store.create({ ...spec, taskSummary: 'ReadOutside' })], 'other-session');
  await expect(call(outside.member, { op: 'view' })).rejects.toThrow(/未获/);
  expect(await other.call(outside.member, { op: 'view', group: 'auth' })).toEqual({ plans: [] });
});

test('restart preserves a blocked plan and replacement starts its own plan on the same ticket', async () => {
  const work = workspace();
  const ticket = work.store.create(spec);
  const [original] = work.store.reserve([ticket], 'first-session');
  await work.call(original.member, { op: 'init', items: ['复核结果'] });
  await work.call(original.member, { op: 'block', task: '复核结果', reason: '证据未到' });

  work.restart();
  const historic = await work.call(original.member, { op: 'view', ticket });
  expect(historic).toMatchObject({ plans: [{ member: original.member, ticket, list: [
    { items: [{ task: '复核结果', status: 'blocked', reason: '证据未到' }] },
  ] }] });
  work.store.interrupt(original.member, '确认成员停止');
  work.store.unblock(ticket, '证据已到');
  const [replacement] = work.store.reserve([ticket], 'replacement-session');
  expect(replacement.member).not.toBe(original.member);
  expect(() => assertPlanComplete(work.store.view(), replacement.member)).toThrow(/尚无有效/);
  await expect(work.call(original.member, { op: 'start', task: '复核结果' })).rejects.toThrow(/派工/);
  await work.call(replacement.member, { op: 'init', items: ['复核结果'] });
  await work.call(replacement.member, { op: 'done', task: '复核结果' });
  assertPlanComplete(work.store.view(), replacement.member);
  expect(await work.call(replacement.member, { op: 'view', member: original.member, ticket })).toEqual(historic);
});
