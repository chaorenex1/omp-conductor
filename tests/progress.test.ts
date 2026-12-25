import { afterEach, beforeEach, expect, jest, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Board, Spec, Store, TeamReport } from '../src/model.ts';
import { progressSummary, watchProgress } from '../src/progress.ts';
import { openStore } from '../src/store.ts';

const cleanup: (() => void)[] = [];
beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => {
  for (const dispose of cleanup.splice(0).reverse()) dispose();
  jest.restoreAllMocks();
  jest.useRealTimers();
});

const coordinatorSession = 'coordinator-session';
const verified = 'a'.repeat(40);
const revision = { branch: 'auth', base: verified, head: verified };

function fixture(native = false) {
  const root = mkdtempSync(join(tmpdir(), 'conductor-progress-'));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const store = openStore(root);
  const write = openStore(root);
  cleanup.push(() => store.close(), () => write.close());
  store.start('完成账户模块', native ? {
    backend: 'native', project: 'auth', root, repo: join(root, 'private.git'),
    main: verified, branch: 'integration', head: verified,
  } : undefined);
  const { member } = store.claimCoordinator('main-session', 'Main');
  store.connectCoordinator(member, coordinatorSession);
  const sent: TeamReport[] = [];
  const start = (owner = member) => {
    const stop = watchProgress(store, owner, report => { sent.push(report); });
    cleanup.push(stop);
    return stop;
  };
  return { root, store, write, member, sent, start };
}

function startNativeAssignment(store: Store, root: string, target: string) {
  const [active] = store.reserve([target], coordinatorSession);
  const lease = store.view().native!.groups!.find(group => group.name === active.group)!.lease!;
  const groupSession = `${active.phase}-group`;
  const expertSession = `${active.phase}-expert`;
  const cwd = join(root, groupSession);
  mkdirSync(cwd);
  store.bind(active.member, revision);
  store.attachGroup(lease.member, coordinatorSession, groupSession, cwd, process.pid);
  store.startBatch(lease.member, groupSession);
  const expertCwd = active.phase === 'work' ? cwd : join(root, expertSession);
  if (expertCwd !== cwd) mkdirSync(expertCwd);
  store.bindExpert(active.member, groupSession, expertSession, expertCwd);
  return { member: active.member, session: expertSession };
}

const tick = (ms: number) => jest.advanceTimersByTime(ms);
const task: Spec = {
  access: 'inspect', brief: '独立查验账户模块', title: '核对登录流程', role: 'backend', reviewer: 'auditor',
  taskSummary: 'InspectAuth', reviewSummary: 'ReviewAuth', resources: [], depends: [], criteria: ['接口契约明确'],
};

function plan(store: Store, member: string, active: string) {
  store.updateTodo(member, draft => {
    draft.list = [{ phase: '交付计划', items: [
      { task: '拆解账户模块', status: 'completed' }, { task: active, status: 'in_progress' },
      { task: '组织独立验收', status: 'pending' },
    ] }];
  });
}

test('coalesces normal cross-session updates, then backs off without rereading the board', () => {
  const { store, write, member, start, sent } = fixture();
  const view = spyOn(store, 'view');
  const probes = spyOn(store, 'revision');
  start();
  tick(400);
  plan(write, member, '检查实现');
  tick(400);
  plan(write, member, '跟踪接口变更');
  tick(400);
  expect(sent).toEqual([]);
  tick(1_200);
  expect(sent).toHaveLength(1);
  expect(sent[0].urgent).toBe(false);
  expect(sent[0].text).toContain('拆解账户模块');
  expect(sent[0].text).toContain('跟踪接口变更');
  expect(sent[0].text).toContain('组织独立验收');
  expect(sent[0].text).not.toContain('检查实现');

  tick(5_000); // Let any revision signal from writing the report settle.
  view.mockClear();
  probes.mockClear();
  tick(6_000);
  expect(view).not.toHaveBeenCalled();
  expect(probes.mock.calls.length).toBeGreaterThan(0);
  expect(probes.mock.calls.length).toBeLessThan(8);
  expect(sent).toHaveLength(1);
});

test('alerts on blockers and user feedback without waiting for the normal debounce', () => {
  const { write, member, start, sent } = fixture();
  start();
  plan(write, member, '跟踪接口变更');
  tick(150);
  write.updateTodo(member, draft => {
    draft.list[0].items[1] = { task: '跟踪接口变更', status: 'blocked', reason: '缺少接口契约' };
  });
  tick(400);
  expect(sent).toHaveLength(1);
  expect(sent[0].urgent).toBe(true);
  expect(sent[0].text).toContain('缺少接口契约');

  write.message({ from: 'Main', to: member, text: '优先兼容旧客户端', at: Date.now(), kind: 'feedback' });
  write.message({ from: member, to: 'Main', text: '是否保留旧令牌？', at: Date.now(), kind: 'question' });
  tick(400);
  expect(sent).toHaveLength(2);
  expect(sent[1].urgent).toBe(true);
  expect(sent[1].text).toContain('优先兼容旧客户端');
  expect(sent[1].text).toContain('是否保留旧令牌？');
  tick(3_000);
  expect(sent).toHaveLength(2);
});

test('reports a rejected review even after re-dispatch has cleared its current status', () => {
  const { write, start, sent } = fixture();
  const id = write.create(task);
  const [worker] = write.reserve([id], 'coordinator-session');
  write.report(worker.member, { outcome: 'submit', summary: '已核对', evidence: ['接口说明'] });
  const [reviewer] = write.reserve([id], 'coordinator-session');
  start();
  tick(2_000);
  write.report(reviewer.member, { outcome: 'reject', summary: '缺少失效令牌用例', evidence: ['验收记录'] });
  write.reserve([id], 'coordinator-session');
  tick(2_100);
  expect(sent).toHaveLength(2);
  expect(sent[1].urgent).toBe(true);
  expect(sent[1].text).toContain('缺少失效令牌用例');
});

test('counts deliveries that are outside the group’s ticket previews without treating them as accepted', () => {
  const { root, write, start, sent } = fixture(true);
  write.group('auth');
  for (const title of ['检查现有接口', '检查会话撤销']) write.create({ ...task, title, group: 'auth' });
  const id = write.create({ ...task, group: 'auth' });
  const worker = startNativeAssignment(write, root, id);
  start();
  tick(2_000);
  write.report(worker.member, { outcome: 'submit', summary: '已核对', evidence: ['接口说明'] }, verified, worker.session, verified);
  tick(3_000);
  expect(sent).toHaveLength(1);
  tick(28_000);
  expect(sent).toHaveLength(2);
  expect(sent[1].urgent).toBe(false);
  expect(sent[1].text).toMatch(/工单已验收 0\/3.*待审 1/);
});

test('local progress retains completed work but drops stale in-flight plan items after handoff', () => {
  const { write, start, sent } = fixture();
  const id = write.create(task);
  const [worker] = write.reserve([id], coordinatorSession);
  write.updateTodo(worker.member, draft => {
    draft.list = [{ phase: '执行', items: [
      { task: '核对接口文档', status: 'completed' },
      { task: '旧成员已交件的在途事项', status: 'in_progress' },
    ] }];
  });
  write.report(worker.member, { outcome: 'submit', summary: '已核对', evidence: ['接口说明'] });
  const [reviewer] = write.reserve([id], coordinatorSession);
  write.updateTodo(reviewer.member, draft => {
    draft.list = [{ phase: '审阅', items: [{ task: '独立检查访问控制', status: 'in_progress' }] }];
  });
  start();
  tick(2_000);
  expect(sent[0].text).toContain('核对接口文档');
  expect(sent[0].text).toContain('独立检查访问控制');
  expect(sent[0].text).not.toContain('旧成员已交件的在途事项');
});

test('tracks native handoff checkpoints and accepted work, with a final summary after publication', () => {
  const { root, store, write, member, start, sent } = fixture(true);
  write.group('auth');
  const id = write.create({ ...task, group: 'auth' });
  const worker = startNativeAssignment(write, root, id);
  write.report(worker.member, { outcome: 'submit', summary: '已核对', evidence: ['接口说明'] }, verified, worker.session, verified);
  const reviewer = startNativeAssignment(write, root, 'auth');
  start();
  tick(2_000);
  expect(sent[0].text).toMatch(/TODO 已完成 1 项（[^）]+：提交工单证据/);
  expect(sent[0].text).toMatch(/在办：[^\n]+：提交独立验收结论/);
  write.report(reviewer.member, { outcome: 'pass', summary: '审阅通过', evidence: ['验收记录'] }, verified, reviewer.session);
  tick(2_100);
  expect(sent).toHaveLength(2);
  expect(sent[1].urgent).toBe(true);
  expect(sent[1].text).toMatch(/auth.*已完成/);
  write.stopCoordinator(member, '团队已交付');
  write.beginPublish();
  write.finish(verified);
  const final = progressSummary(store.view());
  expect(final.urgent).toBe(true);
  expect(final.key).toStartWith('final:');
  expect(final.text).toContain('已结束');
  expect(final.text).toContain(`已发布：${verified}`);
  expect(final.text).toContain('核对登录流程');
  tick(2_100);
  expect(sent).toHaveLength(3);
  expect(sent[2].urgent).toBe(true);
  expect(sent[2].text).toContain(`已发布：${verified}`);
  expect(store.view().reports?.at(-1)?.key).toBe(sent[2].key);
  const revisionCount = spyOn(store, 'revision');
  tick(5_000);
  expect(revisionCount).not.toHaveBeenCalled();
  start();
  tick(5_000);
  expect(sent).toHaveLength(3);
});

test('native progress distinguishes blocked groups, lease generation and publication state', () => {
  const board: Board = {
    goal: '交付鉴权', paused: false, closed: false, decisions: [], tickets: [],
    native: { backend: 'native', repo: 'PrivateRepo', root: 'Project', project: 'auth', main: 'base', branch: 'integration', head: 'verified',
      groups: [
        { name: 'landed', status: 'done' },
        { name: 'auth', status: 'blocked', reason: '等待恢复', lease: {
          member: 'Task-Coordinate.Task-GroupAuth-2', owner: 'Child', generation: 2, state: 'closed', phase: 'verify', cwd: import.meta.dir,
        } },
      ],
    },
  };
  const blocked = progressSummary(board);
  expect(blocked.urgent).toBe(true);
  expect(blocked.text).toMatch(/任务组 landed · 已完成/);
  expect(blocked.text).toMatch(/任务组 auth 阻塞：等待恢复/);
  expect(blocked.text).toContain('第 2 代 · 集成验证 · 已关闭 · 工作区待回收');
  board.native!.publishing = true;
  const pending = progressSummary(board);
  expect(pending.key).toStartWith('publishing:');
  expect(pending.text).toContain('确认发布结果');
  expect(pending.text).not.toContain('已发布：');
  board.closed = true;
  delete board.native!.publishing;
  board.native!.published = 'public-version';
  expect(progressSummary(board).text).toContain('已发布：public-version');
});

test('deduplicates across a reopened database despite native reports and clock-only writes', () => {
  const { root, store, write, member, start, sent } = fixture();
  plan(write, member, '跟踪接口变更');
  const stop = start();
  tick(2_000);
  expect(sent).toHaveLength(1);
  expect(store.view().reports?.at(-1)?.key).toBe(sent[0].key);
  stop();
  write.message({ from: member, to: 'Main', text: '准备验收', at: Date.now(), kind: 'progress' });
  const reopened = openStore(root);
  cleanup.push(() => reopened.close(), watchProgress(reopened, member, report => { sent.push(report); }));
  tick(2_000);
  plan(store, member, '跟踪接口变更');
  tick(3_000);
  expect(sent).toHaveLength(1);
  expect(store.view().reports).toHaveLength(2);
});

test('merges ordinary steps several seconds apart and lets a new blockage bypass the gap', () => {
  const { write, member, start, sent } = fixture();
  start();
  tick(2_000);
  for (const step of ['拆解', '建组', '准备派工']) {
    plan(write, member, step);
    tick(5_000);
  }
  expect(sent).toHaveLength(1);
  tick(15_000);
  expect(sent).toHaveLength(2);
  expect(sent[1].text).toContain('准备派工');
  write.updateTodo(member, p => {
    p.list[0].items[1] = { task: '派工', status: 'blocked', reason: '需要用户决策' };
  });
  tick(2_100);
  expect(sent).toHaveLength(3);
  expect(sent[2].urgent).toBe(true);
  expect(sent[2].text).toContain('需要用户决策');
});

test('bounds a busy batch and releases its probes when disposed', () => {
  const { store, write, member, start, sent } = fixture();
  const dispose = start();
  for (let i = 0; i < 7; i++) {
    plan(write, member, `进展 ${i}`);
    tick(400);
  }
  expect(sent).toHaveLength(1);
  expect(sent[0].text).toMatch(/进展 [56]/);
  dispose();
  const revision = spyOn(store, 'revision');
  write.pause(true);
  tick(5_000);
  expect(sent).toHaveLength(1);
  expect(revision).not.toHaveBeenCalled();
});

test('reports pause and resume, but stops reading after coordinator shutdown', () => {
  const { store, write, member, start, sent } = fixture();
  start('Another-Coordinator');
  tick(3_000);
  expect(sent).toEqual([]);
  const dispose = start();
  tick(2_000);
  write.pause(true);
  tick(2_100);
  expect(sent.at(-1)?.text).toContain('已暂停');
  write.pause(false);
  tick(2_100);
  expect(sent.at(-1)?.text).toContain('已恢复');
  write.stopCoordinator(member, '执行器已停止');
  tick(2_100);
  expect(sent.at(-1)?.text).toContain('协调者已停止');
  const revision = spyOn(store, 'revision');
  tick(5_000);
  expect(revision).not.toHaveBeenCalled();
  dispose();
});
