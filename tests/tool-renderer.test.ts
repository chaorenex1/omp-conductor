import { expect, test } from 'bun:test';
import { stripVTControlCharacters } from 'node:util';
import '@oh-my-pi/pi-coding-agent/ui/tools/index';
import { toolPresenter } from '@oh-my-pi/pi-coding-agent/ui/tools/registry';
import { legacyParts } from '@oh-my-pi/pi-coding-agent/ui/tools/legacy';
import { currentTheme } from '@oh-my-pi/pi-tui/theme/runtime';
import { ThemeSymbols } from '@oh-my-pi/pi-tui/theme/symbols';
import { visibleWidth } from '@oh-my-pi/pi-tui/text/width';
import { isUiNode } from '@oh-my-pi/pi-tui/node';
import { toolDisplay } from '../src/ui/tool-renderer.ts';
import { boardResponse } from '../src/tools/board-response.ts';
import type { DirectoryTeam } from '../src/tools/directory.ts';
import { response } from '../src/tools/response.ts';
import '../src/ui/tool-presenters.ts';

const compact = { expanded: false, isPartial: false };
const expanded = { ...compact, expanded: true };
const theme = currentTheme();
const plain = (rows: readonly string[]) => stripVTControlCharacters(rows.join('\n'));

test('a narrow board separates ticket records, executions and native jobs, safely expanding evidence', () => {
  const display = toolDisplay('board');
  const result = response({ workspace: { teamId: 'search-team' }, groups: [{ groupId: 'api' }], tickets: [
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
    expect(plain(call.render(48))).toMatch(/团队看板.*按组查看.*api/);
    expect(short).toMatch(/T1.*完成.*验证接口/);
    expect(short).toMatch(/成员.*执行状态[\s\S]*Api.*尚未确认启动/);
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

test('live and replayed cards use one header, keep the body above details, and never append wire or call records', () => {
  const args = { action: 'report', summary: '已验证清空搜索', evidence: ['已检查空列表'], opKey: 'private-call-key' };
  const report = { id: 4, coordinator: 'SearchLead', summary: args.summary, next: '补测迟到响应', evidence: args.evidence };
  const result = response({ report, internal: { token: 'hidden-value' } });
  for (const options of [compact, expanded]) {
    const state = { ...options, argsComplete: true, executionStarted: true };
    const live = legacyParts(toolDisplay('supervise'), args, state, result);
    const replay = toolPresenter('supervise')!.result!(result, state, args)!;
    for (const parts of [live.parts, replay.term?.parts] as const) {
      for (const width of [112, 35]) {
        const rows = (parts as readonly { render(width: number): string[] }[]).flatMap(part => part.render(width));
        const output = plain(rows);
        expect(output.match(/进度汇报/g)).toHaveLength(1);
        if (width === 112) expect(plain([rows[0]!])).toMatch(/进度汇报.*发布报告.*SearchLead.*报告 #4/);
        expect(output).toContain('已验证清空搜索');
        expect(output).toContain('补测迟到响应');
        expect(output).not.toMatch(/记录详情|private-call-key|hidden-value|coordinator:|summary:/);
        expect(rows.every(row => visibleWidth(row) <= width)).toBeTrue();
      }
    }
  }
});

test('cards distinguish project teams, branch saves and merges, partial worktree delivery and reported Git', () => {
  const render = (name: Parameters<typeof toolDisplay>[0], data: object, args: object = {}, options = compact) =>
    plain(toolDisplay(name).renderResult(response(data), options, theme, args).render(112));
  const teams = render('board', { state: 'project', projectGoal: 'Modernize search', teams: [
    { teamId: 'team-1', teamName: 'Builder', teamTask: 'Index records', coordinatorLaunch: { phase: 'cleaning', failure: 'Mount unavailable' },
      executions: [{ name: 'Indexer', status: 'blocked' }] },
    { teamId: 'team-2', teamName: 'Reviewer', teamTask: 'Verify index', reportedGit: { state: 'committed', commit: 'some-sha' } },
  ] });
  expect(teams).toMatch(/Modernize search[\s\S]*Builder[\s\S]*Mount unavailable[\s\S]*Indexer[\s\S]*Reviewer[\s\S]*some-sha/);
  expect(teams).toContain('Conductor 未独立核验');
  expect(render('board', { workspace: { mode: 'isolated' }, tickets: [] }, {}, expanded)).not.toMatch(/isolated|隔离/);

  const merged = render('handoff', { disposition: 'merged', kind: 'files', paths: ['merged.txt'],
    save: { head: 'saved-ref', paths: ['saved.txt'] }, push: { head: 'main-ref', paths: ['merged.txt'] } });
  expect(merged).toMatch(/已合入虚拟主线[\s\S]*saved\.txt[\s\S]*已保存到专家分支[\s\S]*merged\.txt/);
  expect(merged).toContain('未写入真实工作树');
  const conflicted = render('handoff', { disposition: 'conflict', kind: 'files',
    push: { conflicts: [{ kind: 'overlap', scope: 'main', paths: ['collision.txt'], reason: 'Different edits' }] } });
  expect(conflicted).toMatch(/分支合入冲突[\s\S]*collision\.txt[\s\S]*Different edits/);
  const query = render('board_query', { teamId: 'team-1',
    conflicts: [{ groupId: 'x-a', conflicts: [{ kind: 'overlap', scope: 'draft', paths: ['draft.txt'] }] }] }, { action: 'conflicts' });
  expect(query).toMatch(/虚拟分支冲突[\s\S]*draft\.txt.*内容冲突.*分支草稿.*内容重叠/);

  for (const action of ['deliver', 'delivery']) {
    const partial = render(action === 'deliver' ? 'project' : 'board_query',
      { state: 'partial', written: ['landed.txt'], accepted: ['landed.txt', 'already-matched.txt'], remaining: ['kept.txt'] }, { action });
    expect(partial).toContain('实际写入 1');
    expect(partial).toMatch(/landed\.txt.*实际写入/);
    expect(partial).toMatch(/already-matched\.txt.*确认范围/);
    expect(partial).toMatch(/kept\.txt.*尚未完成/);
    expect(partial).not.toMatch(/already-matched\.txt.*实际写入|kept\.txt.*实际写入/);
  }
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

test('collapsed Main recovery cards show ownership, blockage and next steps even in compacted text-only results', () => {
  const display = toolDisplay('board_query');
  const cases = [
    { state: 'owner_active', owner: 'active', status: '所有者仍活跃', observed: '仍活跃',
      blocker: 'The previous coordinator is active.', next: 'Wait for the coordinator to finish.' },
    { state: 'owner_unknown', owner: 'unknown', status: '所有者状态未知', observed: '未知',
      blocker: 'The coordinator could not be verified as stopped.', next: 'Verify the original owner before taking over.' },
    { state: 'recovery_required', owner: 'stopped', status: '需要恢复', observed: '已证实停止',
      blocker: 'The stopped native manifest could not be verified.', next: 'Resolve the protected restore before resuming.' },
  ] as const;
  for (const entry of cases) {
    const blocked = entry.state === 'recovery_required';
    const reply = boardResponse({
      state: entry.state, runEpoch: 2, owner: { state: entry.owner, retained: true },
      blockers: blocked ? [] : [entry.blocker], restorationBlockers: blocked ? [entry.blocker] : [],
      nextStep: entry.next,
      branches: blocked ? [{ groupId: 'Team', phase: 'protected', resources: { restoreWaiters: 2 },
        evidence: 'Large recovery details '.repeat(1200) }] : [],
    }, {}, { action: 'recovery' }, 42);
    const card = plain(display.renderResult({ content: reply.content }, compact, theme).render(78));
    expect(card).toContain('恢复状态');
    expect(card).toContain(entry.status);
    expect(card).toContain(`协调者：${entry.observed}`);
    expect(card).toContain(`阻塞：${entry.blocker}`);
    expect(card).toContain(`下一步：${entry.next}`);
    expect(card).not.toContain('0 条记录');
    if (blocked) {
      expect(card).toContain('详情需分页读取');
      expect(card).toMatch(/Team.*恢复等待者：2/);
    }
  }
});

test('compact diagnostic cards preserve the local evidence and unsent status within the wire budget', () => {
  const diagnostics = boardResponse({
    state: 'local_diagnostics', stage: 'verifying_content', runEpoch: 5, mountGeneration: 3, lastProgressAt: 1_700_000_000_000,
    blocker: { category: 'PROTECTED_RESTORE', reason: 'Native restore effect unknown.' },
    nextStep: 'Verify the retained restore reservation.', evidence: { path: '.omp/conductor/state.db' },
    reportIssue: { available: false, sent: false }, groups: [{ groupId: 'Shared', detail: '独立证据🌍'.repeat(4000) }],
  }, {}, { action: 'diagnostics' });
  expect(Buffer.byteLength(diagnostics.content[0]!.text)).toBeLessThanOrEqual(24 * 1024);
  const card = plain(toolDisplay('board_query').renderResult({ content: diagnostics.content }, compact, theme).render(78));
  expect(card).toContain('本地诊断');
  expect(card).toContain('verifying_content');
  expect(card).toContain('挂载代数 3');
  expect(card).toContain('Native restore effect unknown.');
  expect(card).toContain('.omp/conductor/state.db');
  expect(card).toContain('没有上报');
  expect(card).toContain('Verify the retained restore reservation.');
});

test('compact board cards keep waiting, admitted, cancellation and cleanup distinct without inferring execution', () => {
  const blocker = { reason: 'Restore has not advanced.', next: 'Inspect the original job.' };
  const hold = { id: 'prep', name: 'Waiting', phase: 'preparing', stage: 'restore:opening', requestedAt: 1_000_000,
    waitMs: 5000, blocker, next: blocker.next };
  const activity = { items: [hold,
    { id: 'a', name: 'Admitted', phase: 'admitted', stage: 'admitted' },
    { id: 'c', name: 'Cancelling', phase: 'cleaning', cancelRequestedAt: 2000, cancelPending: true },
    { id: 'd', name: 'Draining', phase: 'cleaning', native: { status: 'cancelled' } },
  ], counts: { preparing: 1, admitted: 1, cancelPending: 1, cleaning: 1 }, blockers: [hold] };
  const projection = { executions: [], jobActivity: activity, plans: [{ evidence: 'Large unrelated evidence '.repeat(1200) }] };
  const first = boardResponse(projection, {}, { action: 'view' }, 31_000);
  const card = plain(toolDisplay('board_query').renderResult({ content: first.content }, compact, theme).render(84));
  expect(card).toMatch(/准备 1.*已入会 1.*待取消 1.*待清理 1/);
  expect(card).toMatch(/Waiting.*准备中，尚未入会.*已记录等待 5 秒/);
  expect(card).toMatch(/阻塞：Restore has not advanced\.[\s\S]*下一步：Inspect the original job\./);
  expect(card).toMatch(/Admitted.*已确认入会/);
  expect(card).toMatch(/Cancelling.*取消待确认/);
  expect(card).toMatch(/Draining.*正在清理.*cancelled/);
  expect(card).not.toContain('实际执行');
  const { next } = (first.details.continuation as { next: { detailVersion: string } });
  const later = boardResponse(projection, { detailPath: ['jobActivity'], detailVersion: next.detailVersion }, { action: 'view' }, 2_000_000);
  expect(later.details).toMatchObject({ sampledAt: 2_000_000, value: activity });
});

test('board and supervision cards identify the warm cancellation target before and after terminal confirmation', () => {
  const native = { id: 'original-spawn', generation: 2, ownerId: 'Lead', status: 'completed', endTime: 10 };
  for (const terminal of [false, true]) {
    const cancelledJob = { id: 'warm-turn', generation: 7, ownerId: 'Lead',
      status: terminal ? 'cancelled' : 'running', ...(terminal ? { endTime: 40 } : {}) };
    const row = { id: 'original-request', name: 'Woken', phase: 'cleaning', stage: 'draining', cancelRequestedAt: 20,
      native, cancelledJob, cancelPending: !terminal, outstanding: terminal ? ['child'] : ['child', 'native-job'] };
    const activity = { counts: { preparing: 0, admitted: 0, cancelPending: terminal ? 0 : 1, cleaning: terminal ? 1 : 0 },
      items: [row], blockers: [] };
    const paged = boardResponse({ jobActivity: activity, goal: 'long goal '.repeat(3000) }, {}, { action: 'view' });
    expect(paged.details.jobActivity).toMatchObject({ items: [{ native, cancelledJob }] });
    for (const [name, result] of [
      ['board', response({ jobActivity: activity })],
      ['board_query', { content: paged.content }],
      ['supervise', response({ jobActivity: activity, report: { id: 3 } })],
    ] as const) {
      const card = plain(toolDisplay(name).renderResult(result, compact, theme).render(96));
      expect(card).toMatch(terminal ? /Woken.*正在清理.*cancelled/ : /Woken.*取消待确认.*running/);
      expect(card).toMatch(/原始作业.*original-spawn.*代次 2.*completed/);
      expect(card).toMatch(terminal ? /取消目标.*warm-turn.*代次 7.*cancelled/ : /取消目标.*warm-turn.*代次 7.*running/);
    }
  }
});

test('plan receipts show their own revision and preserve paging and execution identity', () => {
  const display = toolDisplay('team_todo');
  const result = response({ plan: { member: 'PageLead', revision: 4, runEpoch: 2, historical: false, executionId: 'real-execution',
    list: [{ phase: 'Check result', items: [{ itemId: 'first', task: 'Inspect proof', status: 'abandoned' }] }] } });
  const call = display.renderCall({ op: 'abandon', revision: 3, itemId: 'first' }, compact, theme);
  expect(plain(call.render(52))).toMatch(/团队待办.*撤销.*r3/);
  const summary = plain(display.renderResult(result, compact, theme).render(68));
  expect(summary).toMatch(/团队待办.*PageLead.*计划 r4/);
  expect(summary).not.toContain('real-execution');
  expect(summary).toMatch(/Check result.*0\/1[\s\S]*已撤销.*Inspect proof/);
  expect(summary).not.toContain('已登记目标完成');
  expect(plain(display.renderResult(result, expanded, theme).render(42))).toContain('Inspect proof');
  const paged = response({ plans: [{ member: 'PageLead', revision: 4, historical: true, runEpoch: 0 }],
    continuation: { fields: ['plans'], next: { action: 'plans', detailPath: [], detailVersion: 'plan-snapshot-version' } } });
  const query = toolDisplay('board_query');
  expect(plain(query.renderResult(paged, compact, theme).render(52))).toMatch(/计划 r4.*详情需分页读取[\s\S]*历史.*PageLead.*轮次未知/);
  expect(plain(query.renderResult(paged, expanded, theme).render(57))).toContain('plan-snapshot-version');
});

test('plan cards keep steps under their own phases when a later phase finishes first', () => {
  const display = toolDisplay('team_todo');
  const plan = { member: 'Paging', revision: 2, list: [
    { phase: '修复', items: [{ itemId: 'a', task: '调整排序', status: 'pending' }] },
    { phase: '测试', items: [{ itemId: 'b', task: '复现重复结果', status: 'completed' }] },
  ] };
  const card = display.renderResult(response({ plan }), expanded, theme, { op: 'done', itemId: 'b' });
  expect(plain(card.render(60))).toMatch(/修复.*0\/1[\s\S]*调整排序[\s\S]*测试.*1\/1[\s\S]*复现重复结果/);
});

test('a completed ticket and compact admission state are not execution completion', () => {
  const ticket = { id: 'T7', title: 'Verify files', recordStatus: 'completed', recordRev: 2 };
  const card = plain(toolDisplay('ticket').renderResult(response({ state: 'accepted', ticket }), compact, theme).render(64));
  expect(card).toMatch(/工单.*T7.*完成.*r2/);
  expect(card).not.toMatch(/执行中|已启动|已提交/);
  const paged = response({ tickets: [ticket], executions: [{ executionId: 'real', name: 'Expert', status: 'accepted' }],
    continuation: { fields: ['tickets', 'executions'] } });
  const board = plain(toolDisplay('board_query').renderResult(paged, compact, theme).render(72));
  expect(board).toMatch(/Expert.*已受理，尚未确认入会/);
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

test('historical report references and unavailable originals render as reads, not publication or empty lists', () => {
  const display = toolDisplay('board_query');
  const reportDetail = { action: 'report', executionId: 'old-execution', attemptId: 'old-attempt',
    detailPath: ['report'], detailOffset: 0, detailVersion: 'old-version' };
  const call = plain(display.renderCall(reportDetail, compact, theme).render(84));
  expect(call).toMatch(/读取原报告.*old-execution.*old-attempt/);
  expect(call).not.toContain('发布报告');
  const result = response({ reportDetail });
  const available = plain(display.renderResult({ content: result.content }, compact, theme).render(64));
  expect(available).toContain('可读取原报告');
  expect(available).toContain('展开原报告读取位置');
  expect(available).not.toContain('0 条记录');
  expect(plain(display.renderResult(result, expanded, theme).render(64))).toContain('old-version');
  const unavailable = plain(display.renderResult(response({ reportAvailable: false }), compact, theme).render(64));
  expect(unavailable).toContain('无可读原报告');
  expect(unavailable).not.toContain('0 条记录');
  const outline = boardResponse({ goal: 'unrelated board text '.repeat(1600), executions: [{
    executionId: 'old-execution', name: 'Author', status: 'running', active: { attemptId: 'new-attempt' },
    history: [{ attemptId: 'old-attempt', reportDetail }, { attemptId: 'no-report' }],
  }], handoffs: [{ batchId: 'published-batch', reportDetail: { action: 'report', batchId: 'published-batch',
    detailPath: ['report'], detailOffset: 0, detailVersion: 'batch-version' } }] }, {});
  const card = plain(display.renderResult({ content: outline.content }, compact, theme).render(84));
  expect(card).toContain('详情需分页读取');
  expect(card).toMatch(/可读取历史原报告.*old-attempt/);
  expect(card).toMatch(/可读取交件原报告.*published-batch/);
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

test('checklists count actual completion and remain legible when ASCII symbols are empty', () => {
  const palette = { symbols: new ThemeSymbols({ preset: 'ascii', overrides: {
    'tool.todo': '', 'status.info': '', 'status.success': '', 'status.running': '', 'status.shadowed': '',
    'progress.filled': '', 'progress.empty': '', 'tree.branch': '', 'tree.last': '', 'sep.dot': '',
    'checkbox.checked': '', 'checkbox.unchecked': '', 'status.disabled': '',
  } }), style: theme.style.bind(theme) };
  const plan = { member: 'Reporter', revision: 2, runEpoch: 1, list: [{ phase: '修复', items: [
    { itemId: 'a', task: '旧结果清理', status: 'completed' }, { itemId: 'b', task: '中断覆盖', status: 'in_progress' },
    { itemId: 'c', task: '非法替代', status: 'abandoned' }, { itemId: 'd', task: '连续输入', status: 'pending' },
    { itemId: 'e', task: '指定步骤', status: 'pending' },
  ] }] };
  const display = toolDisplay('team_todo');
  const call = plain(display.renderCall({ op: 'start', itemId: 'e' }, { ...compact, isPartial: true }, palette).render(48));
  expect(call).toStartWith('团队待办');
  expect(call).toContain('调用中');
  expect(call).not.toMatch(/\[(?:\+|~|\/|=| )\]|->/);
  const selected = display.renderResult(response({ plan }), compact, palette, { op: 'start', itemId: 'e' });
  const selectedText = plain(selected.render(60));
  expect(selectedText).toMatch(/^团队待办.*开始.*Reporter.*计划 r2.*1\/5/);
  expect(selectedText).toMatch(/修复.*剩余 3 步[\s\S]*指定步骤/);
  expect(selectedText).not.toMatch(/连续输入|旧结果清理|中断覆盖/);
  const checklist = plain(display.renderResult(response({ plan }), expanded, palette, { op: 'start', itemId: 'e' }).render(60));
  expect(checklist).toMatch(/修复.*1\/5[\s\S]*完成.*旧结果清理[\s\S]*执行中.*中断覆盖[\s\S]*连续输入/);
  expect(selectedText).not.toMatch(/\[(?:\+|~|\/|=| )\]/);
  const all = display.renderResult(response({ plans: [plan, { member: 'Outline', historical: true, revision: 1 }] }),
    compact, palette, { op: 'view', all: true });
  expect(plain(all.render(60))).toMatch(/Reporter.*r2.*1 \/ 5[\s\S]*Outline.*r1.*历史.*未提供/);
  expect(plain(all.render(27))).toMatch(/Reporter[\s\S]*完成步骤 1 \/ 5/);
});

test('board tables join only the current attempt to its observed current tool', () => {
  const board = response({ workspace: { mode: 'local' }, groups: [{ groupId: 'g', name: '搜索组' }], executions: [
    { executionId: 'A', name: 'Writer', groupId: 'g', status: 'running', active: { attemptId: 'a2' } },
    { executionId: 'B', name: 'Reviewer', groupId: 'g', status: 'accepted', active: { attemptId: 'b2' } },
  ], ompTasks: [
    { executionId: 'A', attemptId: 'a1', member: 'Writer', status: 'running', stale: true, currentTool: 'legacy' },
    { executionId: 'A', attemptId: 'a2', member: 'Writer', status: 'running', currentTool: 'edit' },
    { executionId: 'B', attemptId: 'b1', member: 'Reviewer', status: 'running', currentTool: 'bash' },
  ] });
  const view = toolDisplay('board').renderResult(board, compact, theme, { groupId: 'g' });
  expect(plain(view.render(90))).toMatch(/Writer.*搜索组.*执行中.*edit[\s\S]*Reviewer.*尚未确认入会.*未记录/);
  expect(plain(view.render(32))).toMatch(/Reviewer[\s\S]*执行状态.*已受理[\s\S]*当前工具 未记录/);
});

test('change pages, recovery receipts and original report fragments keep distinct evidence', () => {
  const query = toolDisplay('board_query');
  const page = { items: [
    { seq: 1, kind: 'saved', groupId: 'g', paths: ['src/two  spaces.ts'], summary: 'Draft saved' },
    { seq: 2, kind: 'conflict', groupId: 'g', paths: ['src/失败.ts'], conflict: { reason: 'Overlapping byte ranges', spans: [{ start: 7, end: 12 }] } },
  ], nextCursor: 2 };
  const result = response(page);
  const args = { action: 'changes', groupId: 'g' };
  const card = plain(query.renderResult(result, compact, theme, args).render(90));
  expect(card).toMatch(/文件变更.*2 个路径.*游标 2[\s\S]*src\/two  spaces\.ts.*草稿[\s\S]*src\/失败\.ts.*内容冲突.*Overlapping/);
  const details = plain(query.renderResult(result, expanded, theme, args).render(48));
  expect(details).toMatch(/7.*12/);
  expect(details).not.toMatch(/spans:|start:|end:/);
  const continued = boardResponse(page, { detailPath: ['items'] }, args);
  const next = plain(query.renderResult({ content: continued.content }, compact, theme, { ...args, detailPath: ['items'] }).render(90));
  expect(next).toMatch(/文件变更.*2 个路径[\s\S]*src\/失败\.ts.*内容冲突/);
  const pending = response({ receipt: { state: 'pending', kind: 'contribution', result: {
    disposition: 'recovery_required', items: [{ index: 0, path: 'old.txt', state: 'receipted' },
      { index: 1, path: 'new.txt', state: 'unknown', reason: 'File guard retained' }],
  } } });
  const receipt = plain(query.renderResult(pending, compact, theme, { action: 'receipt' }).render(80));
  expect(receipt).toMatch(/需要恢复[\s\S]*old\.txt.*已记录回执[\s\S]*new\.txt.*结果待核实/);
  expect(receipt).not.toContain('文件已写入真实工作树');
  const report = response({ format: 'json', offset: 300, chunk: 'partial\\n\x1b]52;c;HIDE\x07fragment', next: { detailOffset: 377 } });
  const original = plain(query.renderResult(report, expanded, theme, { action: 'report' }).render(70));
  expect(original).toContain('原报告分块');
  expect(original).toContain('下页偏移：377');
  expect(original).toContain('fragment');
  expect(original).not.toMatch(/HIDE|发布报告/);
});

test('record, group, project and supervision cards distinguish changed records and reported facts', () => {
  const render = (name: 'ticket' | 'group' | 'project' | 'supervise' | 'handoff', data: object, args: object) =>
    plain(toolDisplay(name).renderResult(response(data), compact, theme, args).render(90));
  const ticket = render('ticket', { state: 'accepted', ticket: { id: 'T', title: '空状态', assignee: 'Ada', groupId: 'g', depends: ['T0'],
    recordStatus: 'cancelled', recordRev: 2, reason: '已并入 T0' } }, { action: 'cancel', expectedRecordRev: 1 });
  expect(ticket).toMatch(/负责人：Ada[\s\S]*依赖：T0[\s\S]*取消原因：已并入 T0[\s\S]*不代表原生作业已取消[\s\S]*r1 至 r2/);
  const group = render('group', { state: 'accepted', group: { groupId: 'g', purpose: '补测', memberNames: ['Ada'], state: 'paused', planRev: 3 } },
    { action: 'pause', planRev: 2 });
  expect(group).toMatch(/已暂停.*r3[\s\S]*目的：补测[\s\S]*成员配置：Ada/);
  const project = render('project', { state: 'accepted', goalPlan: { revision: 4, text: '新目标', constraints: ['仅修改搜索'] },
    source: { kind: 'feedback', feedbackId: 5 } }, { action: 'update', revision: 3, removeConditions: ['old-scope'] });
  expect(project).toMatch(/目标已更新.*r4[\s\S]*新目标[\s\S]*#5[\s\S]*r3 至 r4[\s\S]*全局约束：仅修改搜索[\s\S]*移除条件：old-scope/);
  const report = { changedSinceReport: true, report: { id: 5, revision: 2, summary: '旧快照',
    evidence: ['B07'], next: '补测试', feedback: [{ decision: 'adjust', summary: '查看失败日志', evidence: ['CHROME_MISSING'] }] },
    ompTasks: [{ member: 'Ada', currentTool: 'read', status: 'running' }] };
  const args = { action: 'inspect', reportId: 5 };
  const supervise = render('supervise', report, args);
  expect(supervise).toMatch(/报告后有变更[\s\S]*Main 建议（不阻塞）[\s\S]*报告时的下一步：补测试[\s\S]*Ada.*read/);
  expect(supervise).not.toMatch(/B07|CHROME_MISSING/);
  const expandedReport = plain(toolDisplay('supervise').renderResult(response(report), expanded, theme, args).render(90));
  expect(expandedReport).toMatch(/报告证据[\s\S]*B07[\s\S]*主会话建议依据[\s\S]*CHROME_MISSING/);
  const handoff = render('handoff', { state: 'succeeded', disposition: 'blocked', outcome: 'blocked' },
    { outcome: 'blocked', summary: '无法启动浏览器', evidence: ['Chromium 不存在'] });
  expect(handoff).toMatch(/阻塞报告已记录 · 未写入工作树[\s\S]*无法启动浏览器[\s\S]*Chromium 不存在/);
});

test('detached boxes apply call selectors to wire-only results and keep text diagnostics alongside details', () => {
  const state = { ...compact, argsComplete: true, executionStarted: true };
  const presenter = toolPresenter('board_query')!;
  const reply = { content: response({ value: { summary: 'Source report', evidence: ['Observed request'] }, version: 'aaa', next: null }).content };
  const view = presenter.result!(reply, state, { action: 'report', batchId: 'old-batch', detailPath: ['report'] })!;
  const parts = view.term?.parts as { render(width: number): string[] }[];
  expect(view.term?.boxed).toBe(true);
  expect(plain(parts.flatMap(part => part.render(80)))).toMatch(/读取原报告.*old-batch[\s\S]*原报告已读取[\s\S]*Observed request/);
  const display = toolDisplay('board_query');
  const failed = display.renderResult({ details: { code: 'READ_BLOCKED' }, isError: true, content: [
    { type: 'image' }, { type: 'text', text: 'Blocked by ownership check.\x1b[2J' },
  ] }, expanded, theme);
  expect(plain(failed.render(60))).toMatch(/执行失败.*READ_BLOCKED[\s\S]*Blocked by ownership check\./);
  const partial = display.renderResult({ content: [{ type: 'text', text: '{"receipt":"unfinished' }] },
    { ...compact, isPartial: true }, theme);
  expect(plain(partial.render(60))).not.toContain('unfinished');
});

test('directory cards separate teams and do not invent addresses for recorded members', () => {
  const data = { state: 'directory', teams: [
    { teamId: 'search', teamName: '搜索', goal: '重建搜索索引', status: 'active',
      coordinator: { member: 'Lead', role: 'coordinator', status: 'running', address: 'agent://Lead' },
      experts: [
        { member: 'Reviewer', role: 'audit', task: '校验\x1b]52;c;HIDE\x07数据', status: 'completed' },
        { member: 'Writer', role: 'implementer', status: 'running', address: 'agent://Lead.Writer' },
        { member: 'Support', role: 'support', status: 'running' },
        { member: 'Last', role: 'audit', status: 'starting', address: 'agent://Lead.Last' },
      ] },
    { teamId: 'docs', goal: '更新文档', status: 'stopped', experts: [
      { member: 'Reviewer', role: 'docs', task: '检查说明', status: 'stopped' },
    ] },
  ] } satisfies { state: 'directory'; teams: DirectoryTeam[] };
  const result = response(data);
  const args = { action: 'directory' };
  for (const [name, reply] of [['board', result], ['board_query', { content: result.content }]] as const) {
    const display = toolDisplay(name);
    const call = plain(display.renderCall(args, compact, theme).render(80));
    expect(call).toContain('成员目录');
    const view = display.renderResult(reply, compact, theme, args);
    const short = plain(view.render(90));
    expect(short).toMatch(/2 个团队[\s\S]*可联系 3 人[\s\S]*搜索[\s\S]*重建搜索索引/);
    expect(short).toMatch(/Lead[\s\S]*agent:\/\/Lead[\s\S]*Reviewer[\s\S]*查询时不可联系/);
    expect(short).not.toMatch(/团队 ID|校验数据/);
    expect(short).toMatch(/另有 1 名专家[\s\S]*docs[\s\S]*更新文档[\s\S]*Reviewer/);
    expect(short).not.toMatch(/HIDE|agent:\/\/.*Reviewer|agent:\/\/Lead\.Last/);
    const detail = display.renderResult(reply, expanded, theme, args);
    const full = plain(detail.render(80));
    expect(full).toMatch(/团队 ID：search[\s\S]*校验数据[\s\S]*agent:\/\/Lead\.Last/);
    expect(full).not.toMatch(/HIDE|记录详情|teamId:/);
    expect(detail.render(18).every(row => visibleWidth(row) <= 18)).toBe(true);
  }
  const empty = toolDisplay('board_query').renderResult(response({ state: 'directory', teams: [] }), compact, theme);
  expect(plain(empty.render(80))).toMatch(/成员目录[\s\S]*0 个团队[\s\S]*可联系 0 人/);
});

test('a paginated directory preview does not mistake omitted members for unavailable ones', () => {
  const args = { action: 'directory' };
  const team: DirectoryTeam = { teamId: 'search', goal: 'Search', status: 'running',
    coordinator: { member: 'Lead', role: 'coordinator', status: 'running', address: 'agent://Lead' },
    experts: [{ member: 'Writer', role: 'expert', status: 'running', task: 'x'.repeat(25_000), address: 'agent://Lead.Writer' }],
  };
  const display = toolDisplay('board_query');
  const outline = boardResponse({ state: 'directory', teams: [team] }, {}, args);
  const short = plain(display.renderResult({ content: outline.content }, compact, theme, args).render(90));
  expect(short).toMatch(/成员目录.*详情需分页读取[\s\S]*search[\s\S]*board_query/);
  expect(short).not.toMatch(/不可联系|可联系 0 人|专家 0 人/);

  const nextArgs = { ...args, detailPath: ['teams'] };
  const next = boardResponse({ state: 'directory', teams: [{ ...team, experts: [] }] }, nextArgs, args);
  expect(plain(display.renderResult({ content: next.content }, compact, theme, nextArgs).render(90)))
    .toMatch(/成员目录[\s\S]*可联系 1 人[\s\S]*agent:\/\/Lead/);
});

test('detached broadcast cards prioritize failures without exposing the message body', () => {
  const args = { scope: 'experts', message: 'PRIVATE BROADCAST\nDO NOT PRINT' };
  const receipt = { state: 'partial', scope: 'experts', delivered: 4, failed: 1, recipients: [
    ...[1, 2, 3, 4].map(i => ({ address: `agent://Team.Expert${i}`, outcome: 'injected' })),
    { address: 'agent://Team.Offline', outcome: 'failed', error: `收件人已离线：${args.message}` },
  ] };
  const result = { content: [...response(receipt).content, { type: 'text' as const, text: args.message }], isError: true };
  const before = structuredClone(result);
  const presenter = toolPresenter('team_broadcast')!;
  for (const options of [compact, expanded]) {
    const view = presenter.result!(result, { ...options, argsComplete: true, executionStarted: true }, args)!;
    const parts = view.term?.parts as { render(width: number): string[] }[];
    const output = plain(parts.flatMap(part => part.render(90)));
    expect(output).toMatch(/团队广播.*专家.*部分送达[\s\S]*送达 4.*失败 1/);
    expect(output).toMatch(/agent:\/\/Team\.Offline.*失败[\s\S]*收件人已离线/);
    expect(output).not.toMatch(/PRIVATE BROADCAST|DO NOT PRINT/);
    if (options.expanded) expect(output).toContain('agent://Team.Expert4');
  }
  expect(result).toEqual(before);
  expect(args.message).toBe('PRIVATE BROADCAST\nDO NOT PRINT');
});

test('broadcast cards distinguish an empty scope from a failed send and a successful send', () => {
  const display = toolDisplay('team_broadcast');
  const render = (data: object, isError = false) =>
    plain(display.renderResult({ ...response(data), isError }, compact, theme).render(90));
  expect(render({ state: 'empty', scope: 'coordinators', delivered: 0, failed: 0, recipients: [] }))
    .toMatch(/团队广播.*协调者.*没有可联系的收件人[\s\S]*送达 0.*失败 0/);
  expect(render({ state: 'failed', scope: 'all', delivered: 0, failed: 1, recipients: [
    { address: 'agent://Lead', outcome: 'failed' },
  ] }, true)).toMatch(/团队广播.*全体成员.*广播失败[\s\S]*送达 0.*失败 1[\s\S]*agent:\/\/Lead.*失败/);
  expect(render({ state: 'sent', scope: 'all', delivered: 1, failed: 0, recipients: [
    { address: 'agent://Lead', outcome: 'revived' },
  ] })).toMatch(/广播已送达[\s\S]*送达 1.*失败 0[\s\S]*agent:\/\/Lead.*送达.*恢复/);
});
