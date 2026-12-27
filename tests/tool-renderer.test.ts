import { expect, test } from 'bun:test';
import { stripVTControlCharacters } from 'node:util';
import '@oh-my-pi/pi-coding-agent/ui/tools/index';
import { toolPresenter } from '@oh-my-pi/pi-coding-agent/ui/tools/registry';
import { currentTheme } from '@oh-my-pi/pi-tui/theme/runtime';
import { ThemeSymbols } from '@oh-my-pi/pi-tui/theme/symbols';
import { visibleWidth } from '@oh-my-pi/pi-tui/text/width';
import { isUiNode } from '@oh-my-pi/pi-tui/node';
import { toolDisplay } from '../src/ui/tool-renderer.ts';
import { boardResponse } from '../src/tools/board-response.ts';
import { response } from '../src/tools/response.ts';
import '../src/ui/tool-presenters.ts';

const compact = { expanded: false, isPartial: false };
const expanded = { ...compact, expanded: true };
const theme = currentTheme();
const plain = (rows: readonly string[]) => stripVTControlCharacters(rows.join('\n'));

test('a narrow board separates ticket records, executions and native jobs, safely expanding evidence', () => {
  const display = toolDisplay('board');
  const result = response({ workspace: { mode: 'isolated' }, groups: [{ groupId: 'api' }], tickets: [
    { id: 'T1', title: '验证\x1b]52;c;EXFIL\x07接口\u202e', recordStatus: 'completed' },
    { id: 'T2', title: '其他' }, { id: 'T3', title: '第三项' }, { id: 'T4', title: '第四项' },
  ], executions: [{ executionId: 'real-id', name: 'Api', status: 'starting', history: [{ report: { evidence: ['final-proof'] } }] }],
  ompTasks: [{ member: 'Review', status: 'running', currentTool: 'read' }] });
  const before = structuredClone(result);
  for (const preset of ['unicode', 'nerd', 'ascii'] as const) {
    const palette = { symbols: new ThemeSymbols({ preset }), style: theme.style.bind(theme) };
    const call = display.renderCall({ groupId: 'api\n\x1b[2J' }, compact, palette);
    const view = display.renderResult(result, compact, palette);
    const detail = display.renderResult(result, expanded, palette);
    const short = plain(view.render(48));
    expect(plain(call.render(48))).toContain('团队看板  api');
    expect(short).toMatch(/T1.*完成.*验证接口/);
    expect(short).toMatch(/实际执行.*Api.*尚未确认启动/);
    expect(short).toMatch(/OMP 作业.*Review.*执行中/);
    expect(short).toContain('另有 1 条');
    expect(short).not.toContain('final-proof');
    expect(plain(detail.render(60))).toContain('final-proof');
    for (const width of [1, 18, 42, 110]) {
      const lines = [...call.render(width), ...view.render(width), ...detail.render(width)];
      expect(lines.every(line => visibleWidth(line) <= width && line.isWellFormed())).toBe(true);
      expect(plain(lines)).not.toMatch(/EXFIL|[\x1b\x07\u202e]/);
    }
  }
  expect(result).toEqual(before);
});

test('task transcripts keep native call and error rendering, including an old archived input', () => {
  const presenter = toolPresenter('task')!;
  const state = { ...compact, argsComplete: true, executionStarted: true };
  const args = { tasks: [{ name: 'Api', task: 'Inspect result', solutionSpace: 'Use the existing API' }] };
  expect(presenter.call!(args, state)?.head?.title).toBe('Task');
  const failed = presenter.result!({ ...response('Host refused to launch the peer'), isError: true }, state, args);
  expect(failed?.head?.title).toBe('Task');
  expect(failed?.tone).toBe('error');
  expect(presenter.call!({ ids: ['old-record'] }, state)?.head?.title).toBe('Task');
});

test('detached transcripts show compact team receipts and expand text-only replay', () => {
  const state = { ...compact, argsComplete: true, executionStarted: true };
  const ticket = { id: 'T7', title: 'Check changes', recordStatus: 'completed', recordRev: 2 };
  const projection = { groups: [{ groupId: 'api' }], tickets: [ticket], goal: 'long goal '.repeat(1200) };
  for (const [name, data, expected] of [
    ['board', projection, 'T7'], ['board_query', projection, 'Check changes'],
    ['team_todo', { plans: [{ member: 'PageLead', revision: 4, historical: true }] }, '历史'],
    ['project', { state: 'prepared' }, '基线已就绪'], ['group', { group: projection.groups[0] }, 'api'],
    ['ticket', { ticket, id: ticket.id }, 'T7'], ['handoff', { disposition: 'no_change', outcome: 'submit' }, '交件报告已记录'],
    ['project', { state: 'initialization_required' }, '需要初始化'],
    ['supervise', { report: { id: 8, coordinator: 'SearchLead', feedback: { decision: 'adjust', summary: '补查边界' } } }, 'Main 建议（不阻塞）'],
  ] as const) {
    const presenter = toolPresenter(name)!;
    const result = response({ ...data, evidence: 'detail-proof' });
    const original = structuredClone(result);
    const paint = (expand: boolean) => {
      const view = presenter.result!(expand ? { content: result.content } : result, { ...state, expanded: expand }, {})!;
      const body = view.body;
      if (!isUiNode(body) || body.kind !== 'canvas') throw Error(`No transcript card for ${name}`);
      const { paint: render } = body.props() as { paint(width: number): string[] };
      return plain(render(52));
    };
    expect(paint(false)).toContain(expected);
    expect(paint(false)).not.toMatch(/detail-proof|\{"|long goal/);
    expect(paint(true)).toContain('detail-proof');
    expect(result).toEqual(original);
  }
});

test('plan receipts show their own revision and preserve paging and execution identity', () => {
  const display = toolDisplay('team_todo');
  const result = response({ plan: { member: 'PageLead', revision: 4, runEpoch: 2, historical: false, executionId: 'real-execution',
    list: [{ phase: 'Check result', items: [{ itemId: 'first', task: 'Inspect proof', status: 'abandoned' }] }] } });
  const call = display.renderCall({ op: 'abandon', revision: 3, itemId: 'first' }, compact, theme);
  expect(plain(call.render(52))).toMatch(/团队待办.*撤销.*r3/);
  const summary = plain(display.renderResult(result, compact, theme).render(68));
  expect(summary).toMatch(/计划 r4[\s\S]*当前.*PageLead.*real-execution/);
  expect(summary).not.toMatch(/Inspect proof|已登记目标完成/);
  expect(plain(display.renderResult(result, expanded, theme).render(42))).toContain('Inspect proof');
  const paged = response({ plans: [{ member: 'PageLead', revision: 4, historical: true, runEpoch: 0 }],
    continuation: { fields: ['plans'], next: { action: 'plans', detailPath: [], detailVersion: 'plan-snapshot-version' } } });
  const query = toolDisplay('board_query');
  expect(plain(query.renderResult(paged, compact, theme).render(52))).toMatch(/详情需分页读取[\s\S]*历史.*r4.*轮次未知/);
  expect(plain(query.renderResult(paged, expanded, theme).render(57))).toContain('plan-snapshot-version');
});

test('a completed ticket and compact admission state are not execution completion', () => {
  const ticket = { id: 'T7', title: 'Verify files', recordStatus: 'completed', recordRev: 2 };
  const card = plain(toolDisplay('ticket').renderResult(response({ state: 'accepted', ticket }), compact, theme).render(64));
  expect(card).toMatch(/工单记录.*T7.*完成.*r2/);
  expect(card).not.toMatch(/执行中|已启动|已提交/);
  const paged = response({ tickets: [ticket], executions: [{ executionId: 'real', name: 'Expert', status: 'accepted' }],
    continuation: { fields: ['tickets', 'executions'] } });
  const board = plain(toolDisplay('board_query').renderResult(paged, compact, theme).render(72));
  expect(board).toMatch(/实际执行.*Expert.*原生任务已受理，尚未确认入会/);
  expect(board).not.toContain('执行中');
});

test('a paginated board card preserves the real attempt source and pins without making it current evidence', () => {
  const roles = { kind: 'agent', name: 'Reviewer', source: 'user', digest: 'pinned-definition' };
  const attempt = { attemptId: 'a1', roleSource: roles, goalRevision: 2, conditionRevisions: { cases: 1 }, stale: true,
    report: { summary: 'Older observations', evidence: ['No checks run'] } };
  const projection = { goalRevision: 3, goal: 'Current goal', goalPlan: { text: 'Current goal', revision: 3 },
    historicalOriginal: 'Superseded intent',
    executions: [{ executionId: 'actual', name: 'Alice', status: 'stale', history: [attempt] }],
    plans: [{ evidence: 'oversize record '.repeat(1800) }] };
  const summary = boardResponse(projection, {});
  const card = plain(toolDisplay('board').renderResult({ content: summary.content }, compact, theme).render(78));
  expect(card).toMatch(/当前目标 r3.*Current goal/);
  expect(card).toMatch(/最近尝试.*OMP Agent Reviewer.*目标 r2.*已过期/);
  expect(card).toContain('条件版本：cases r1');
  expect(card).not.toMatch(/Superseded intent|Older observations|检查通过/);
  expect(Buffer.byteLength(summary.content[0]!.text)).toBeLessThanOrEqual(24 * 1024);
  const detail = boardResponse(projection, { detailPath: ['executions', 0, 'history', 0] });
  expect(detail.details).toEqual(expect.objectContaining({ value: attempt, next: null }));
});

test('current project cards label feedback, scoped conditions and historical startup text separately', () => {
  const updated = response({ state: 'current', goal: 'Implement the verified fix', historicalOriginal: 'Investigate only',
    goalPlan: { revision: 3, conditions: [{ id: 'cases', memberNames: ['Alice'], revision: 2, text: 'Keep both cases' }] },
    source: { kind: 'feedback', feedbackId: 4 } });
  const card = plain(toolDisplay('project').renderResult(updated, compact, theme).render(76));
  expect(card).toMatch(/当前目标.*r3[\s\S]*Implement the verified fix/);
  expect(card).toMatch(/来源.*feedback.*#4/);
  expect(card).toMatch(/条件 cases r2.*Alice.*Keep both cases/);
  expect(card).toContain('历史启动目标：Investigate only');
});

test('a worktree handoff does not claim Git success, and a conflict remains a blocker', () => {
  const render = (data: object) => plain(toolDisplay('handoff').renderResult(response(data), compact, theme).render(76));
  const proof = render({ disposition: 'published', worktreeApplied: true, batchId: 'landed', outcome: 'ready', paths: ['src/app.ts'], checks: [] });
  expect(proof).toContain('文件已写入真实工作树');
  expect(proof).toContain('未改 Git 索引或引用');
  const report = render({ disposition: 'no_change', outcome: 'submit', paths: [], selectedIds: [] });
  expect(report).toContain('交件报告已记录 · 未改变文件');
  expect(report).not.toContain('已写入真实工作树');
  const reference = render({ disposition: 'no_change', outcome: 'submit', batchId: 'final-report', referencedBatchId: 'landed', paths: [] });
  expect(reference).toContain('未重新写入');
  expect(reference).toContain('final-report');
  expect(reference).toContain('引用批次：landed');
  expect(reference).not.toContain('文件已写入真实工作树');
  const failure = render({ disposition: 'blocked', code: 'MERGE_CONFLICT', reason: 'Latest source version is incompatible' });
  expect(failure).toContain('MERGE_CONFLICT');
  expect(failure).toContain('Latest source version is incompatible');
  expect(failure).not.toContain('已写入真实工作树');
  const partial = render({ disposition: 'aborted_partial', worktreeApplied: true, paths: ['src/app.ts'] });
  expect(partial).toContain('部分文件写入真实工作树后中止');
});

test('historical virtual sharing is not rendered as a verified disk write', () => {
  const historical = { disposition: 'published', shared: true, paths: ['shared.txt'], batchId: 'legacy-batch' };
  const handoff = toolDisplay('handoff');
  const lookup = toolDisplay('board_query');
  const replay = response(historical);
  const receipt = { kind: 'contribution', state: 'succeeded' };
  for (const card of [
    handoff.renderResult({ content: replay.content }, compact, theme),
    lookup.renderResult(response({ receipt: { ...receipt, result: historical } }), compact, theme),
  ]) {
    const rendered = plain(card.render(100));
    expect(rendered).toContain('历史：已共享至虚拟主线');
    expect(rendered).not.toContain('文件已写入真实工作树');
  }
  const actual = lookup.renderResult(response({ receipt: { ...receipt, result: {
    disposition: 'published', worktreeApplied: true, paths: ['real.txt'],
  } } }), compact, theme);
  expect(plain(actual.render(100))).toContain('文件已写入真实工作树');
});

test('board summaries show the scope and missing evidence of inherited checks', () => {
  const data = response({ requiredChecks: [{ name: 'suite', scope: 'development', status: 'missing_evidence' },
    { name: 'shipcheck', scope: 'candidate', status: 'historical_evidence_only' }],
    continuation: { fields: ['requiredChecks'] } });
  for (const tool of ['board', 'board_query'] as const) {
    const summary = plain(toolDisplay(tool).renderResult(data, compact, theme).render(90));
    expect(summary).toMatch(/必需检查：suite.*开发输入.*未记录检查证据/);
    expect(summary).toMatch(/必需检查：shipcheck.*最终输入.*仅有历史检查证据/);
    expect(summary).not.toContain('检查通过');
  }
});

test('goal completion can be displayed alongside a coordinator-reported Git blocker', () => {
  const completion = { revision: 2, completedAt: 10 };
  const project = toolDisplay('project').renderResult(response({ state: 'completed', goalPlan: { revision: 2 }, completion }), compact, theme);
  expect(plain(project.render(64))).toContain('目标完成记录不是 Git 交付结果');
  const blocked = { state: 'blocked' };
  const board = toolDisplay('board').renderResult(response({ goal: 'Goal', completion, reportedGit: blocked }), compact, theme);
  expect(plain(board.render(72))).toMatch(/已登记目标完成[\s\S]*报告 Git 交付受阻（Conductor 未独立核验）/);
  const report = toolDisplay('supervise').renderResult(response({ report: { id: 9, git: blocked, summary: 'Native tool not available' } }), compact, theme);
  expect(plain(report.render(72))).toContain('Conductor 未独立核验');
  expect(plain(report.render(72))).not.toMatch(/本地提交|报告无净变更/);
});
