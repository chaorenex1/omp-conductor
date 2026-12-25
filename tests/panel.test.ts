import { expect, test } from 'bun:test';
import type { AsyncJobSnapshot } from '@oh-my-pi/pi-coding-agent';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Board, Store, Ticket } from '../src/model.ts';
import { createTeamPanel } from '../src/panel.ts';
import { openStore } from '../src/store.ts';

const member = 'Task-CoordinateAuth';
const worker = `${member}.Backend-Api`;
const reviewer = `${member}.Review-Api`;
const start = 'a'.repeat(66);
const commit = 'b'.repeat(66);
const revision = { branch: 'group-auth', base: start, head: commit };
const auth: Ticket = {
  id: 'TK01', title: '鉴权接口', taskSummary: 'AuthApi', reviewSummary: 'ReviewApi',
  brief: '更新接口并保留兼容性。', depends: ['TK02'], group: 'auth', role: '后端', reviewer: '审阅',
  access: 'produce', criteria: ['拒绝空凭证'], resources: ['src/auth.ts'], status: 'blocked',
  reason: '等待测试账号', version: 2, failures: 1,
  history: [
    { id: 'TK01', member: worker, role: '后端', session: 'Child', phase: 'work', version: 1, revision,
      report: { outcome: 'submit', summary: '交付首版', evidence: ['src/auth.ts:30'] } },
    { id: 'TK01', member: reviewer, role: '审阅', session: 'Child', phase: 'review', version: 1, revision,
      report: { outcome: 'reject', summary: '没有覆盖空凭证', evidence: ['tests/auth.ts:15'] } },
  ],
};
const board: Board = {
  goal: '验收新版登录流程', paused: true, closed: false, decisions: ['保留旧入口以兼容已有用户'],
  coordinator: { member, session: 'Parent', parent: 'main', state: 'running', childSession: 'Child' },
  tickets: [auth, { ...auth, id: 'TK02', title: '准备账号', status: 'done', group: 'data', reason: undefined, depends: [], history: [] }],
  layer: { project: 'login', branch: 'integration', head: start, main: start, groups: [
    { name: 'auth', status: 'blocked', revision, frozen: revision, inputs: ['data'], reason: '补齐验收用例' },
    { name: 'data', status: 'done' },
  ] },
  todos: [
    { member, updatedAt: 2000, phase: 'coordinator', list: [{ phase: '调度', items: [{ task: '协调前后端', status: 'in_progress' }] }] },
    { member: worker, updatedAt: 1000, ticket: 'TK01', group: 'auth', phase: 'work', list: [
      { phase: '交付', items: [{ task: '联调鉴权', status: 'blocked', reason: '需要测试凭证' }] },
    ] },
  ],
  messages: [
    { at: 2000, from: worker, to: reviewer, text: '请核对返回码', kind: 'peer' },
    { at: 3000, from: 'main', to: member, text: '不要显示为专家协作', kind: 'feedback' },
  ],
  reports: [
    { at: 1000, key: 'older', text: '已经建立任务组', urgent: false },
    { at: 3000, key: 'newer', text: '请提供测试账号', urgent: true },
  ],
};

function terminal(store: Pick<Store, 'view' | 'revision'>, readJobs: () => AsyncJobSnapshot | null = () => null) {
  let refresh: (now: number) => void = () => {};
  let repaint = 0;
  let stopped = 0;
  let closed = false;
  const size = { columns: 124, rows: 26 };
  const panel = createTeamPanel(store, { size: () => size, requestRender: () => { repaint++; } },
    { style: (_tokens, value) => value }, () => { closed = true; }, readJobs,
    callback => { refresh = callback; return () => { stopped++; }; },
  );
  return {
    size, panel,
    tick(now = Date.now()) { refresh(now); },
    key(raw: string) { panel.handleInput!(raw); },
    screen() { return panel.render(size.columns).join('\n'); },
    get repaint() { return repaint; },
    get stopped() { return stopped; },
    get closed() { return closed; },
  };
}

test('nine readonly tabs show stored work, rationale and coordination evidence', () => {
  const term = terminal({ revision: () => 1, view: () => board });
  const cases = [
    ['团队概览', '已暂停派发', '工单已完成 1/2', '阻塞'],
    ['任务组', 'auth', '组内工单与分工', '依赖 ← TK02'],
    ['TODO 看板', member, '协调前后端', '清单完成不代表工单已交付'],
    ['工单视图', '鉴权接口', '等待测试账号', '依赖 ← TK02'],
    ['分支与版本', '集成基线', '已验证集成版本', '开始时的 main'],
    ['验收记录', '退回', '没有覆盖空凭证', 'tests/auth.ts:15'],
    ['团队消息', '请核对返回码', '发件人：', '收件人：'],
    ['决策记录', '决策 1', '保留旧入口以兼容已有用户'],
    ['运行汇报', '重要汇报', '请提供测试账号'],
  ];
  for (const [index, expected] of cases.entries()) {
    term.key(String(index + 1));
    const output = term.screen();
    for (const token of expected) expect(output).toContain(token);
    expect(output).not.toContain('不要显示为专家协作');
  }
  term.key('\x1b[C'); // wrap 9 → 1
  expect(term.screen().split('\n')[0]).toContain('团队概览');
  term.key('\x1b[D');
  expect(term.screen().split('\n')[0]).toContain('运行汇报');
  term.key('\x1b[B');
  expect(term.screen()).toContain('已经建立任务组');
  term.key('4');
  term.key('\r');
  term.key('\x1b[F');
  expect(term.screen()).toContain('src/auth.ts:30');
  term.key('3');
  term.key('\x1b[B');
  expect(term.screen()).toContain('需要测试凭证');
  console.log(term.screen().split('\n').slice(0, 11).map(line => line.trimEnd()).join('\n'));
  term.panel.dispose!();
});

test('narrow layout filters, expands, scrolls evidence, and reflows without terminal injection', () => {
  const tickets = [auth, {
    ...auth, id: 'TK99', title: '关键\x1b]52;c;EXFIL\x07任务\u202e🚀',
    brief: `${'这是必须完整可读的长文本和汉字🚀。'.repeat(25)}最终内容标记`, history: [],
    resources: [], criteria: [], reason: undefined,
  }];
  const term = terminal({ revision: () => 1, view: () => ({ ...board, tickets }) });
  Object.assign(term.size, { columns: 42, rows: 12 });
  term.key('4');
  term.key('/');
  term.key('\x1b[200~关键任务\x1b[201~');
  term.key('\r');
  expect(term.screen()).toContain('1 条');
  expect(term.screen()).toContain('TK99');
  expect(term.screen()).not.toContain('TK01');
  term.key('\r');
  expect(term.screen()).toContain('▸ 详情');
  expect(term.screen()).toContain('关键任务🚀');
  expect(term.screen()).not.toMatch(/EXFIL|[\x1b\x07\u202e]/);
  term.key('\x1b[6~');
  expect(term.screen()).not.toContain('关键任务🚀');
  term.key('\x1b[F');
  expect(term.screen()).toContain('最终内容标记');

  Object.assign(term.size, { columns: 31, rows: 9 });
  const lines = term.screen().split('\n');
  expect(lines).toHaveLength(9);
  for (const line of lines) {
    expect(Bun.stringWidth(line)).toBeLessThanOrEqual(31);
    expect(line.isWellFormed()).toBe(true);
  }
  term.key('\t');
  expect(term.screen()).toContain('TK99');
  term.key('\x1b');
  term.panel.dispose!();
  expect(term.closed).toBe(true);
  expect(term.stopped).toBe(1);
});

test('a coalesced SQLite revision refresh sees another connection and preserves a selected report', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'conductor-panel-'));
  mkdirSync(join(cwd, '.omp'), { recursive: true });
  const reader = openStore(cwd);
  const writer = openStore(cwd);
  try {
    writer.start(board.goal);
    const coordinator = writer.claimCoordinator('Parent', 'main');
    writer.connectCoordinator(coordinator.member, 'Child');
    writer.addReport({ at: 1000, key: 'one', text: '首条汇报', urgent: false }, coordinator.member);
    let reads = 0;
    const term = terminal({ revision: () => reader.revision(), view: () => { reads++; return reader.view(); } });
    term.key('9');
    expect(term.screen()).toContain('首条汇报');
    term.tick();
    term.tick();
    expect(reads).toBe(1);
    expect(term.repaint).toBe(0);

    writer.addReport({ at: 2000, key: 'two', text: '任务收尾', urgent: false }, coordinator.member);
    writer.addReport({ at: 3000, key: 'three', text: '请求新输入', urgent: true }, coordinator.member);
    writer.pause(true);
    term.tick();
    const screen = term.screen();
    expect(screen).toContain('已暂停派发');
    expect(screen).toContain('请求新输入');
    expect(screen).toMatch(/› .*首条汇报/);
    expect(reads).toBe(2);
    expect(term.repaint).toBe(1);

    term.key('\x1b');
    writer.decide('决策仍可持久化');
    term.tick();
    expect(reader.view().decisions).toContain('决策仍可持久化');
    expect(reads).toBe(2);
    const reopened = terminal(reader);
    reopened.key('8');
    expect(reopened.screen()).toContain('决策仍可持久化');
    reopened.panel.dispose!();
  } finally {
    reader.close();
    writer.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('heartbeat updates observed job activity and elapsed time without re-reading board progress', () => {
  const now = Date.now();
  let running: AsyncJobSnapshot['running'] = [
    { id: member, label: member, type: 'task', status: 'running', startTime: now - 2000 },
    { id: 'Unrelated', label: 'Unrelated', type: 'task', status: 'running', startTime: now - 2000 },
  ];
  let reads = 0;
  const term = terminal({ revision: () => 10, view: () => { reads++; return board; } },
    () => ({ running, recent: [], delivery: { queued: 0, delivering: false, pendingJobIds: [] } }));
  expect(term.screen()).toMatch(/本会话活跃作业 1 \/ 最长 \d+ 秒/);
  term.tick(now + 12000);
  expect(term.screen()).toContain('本会话活跃作业 1 / 最长 14 秒');

  running = running.slice(1);
  term.tick(now + 13200);
  expect(term.screen()).toContain('本会话未检测到团队活跃作业');
  expect(term.screen()).toContain('工单已完成 1/2');
  expect(reads).toBe(1);
  term.panel.dispose!();
});

test('a local board has explicit empty states and never mistakes persisted occupancy for a running job', () => {
  const term = terminal({ revision: () => 1, view: () => ({ ...board, layer: undefined }) });
  expect(term.screen()).toContain('无法核实本会话作业');
  term.key('2');
  expect(term.screen()).toContain('本地模式按工单协作');
  term.key('5');
  expect(term.screen()).toContain('本地模式没有 LayerFS 分支');
  term.panel.dispose!();
});
