import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AsyncJobSnapshot, ExtensionAPI, ExtensionCommandContext, ExtensionRows } from '@oh-my-pi/pi-coding-agent';
import { currentTheme } from '@oh-my-pi/pi-tui/theme/runtime';
import { createTheme } from '@oh-my-pi/pi-tui/theme/theme';
import { visibleWidth } from '@oh-my-pi/pi-tui/text/width';
import { stripVTControlCharacters } from 'node:util';
import { listTeams, openNamedTeam, openWorkspaceStore } from '../src/storage/workspace-store.ts';
import { registerSharedPanel, sharedPanelSource } from '../src/ui/panel.ts';
import { createSharedPanelData } from '../src/ui/panel-data.ts';
import { createPanelRenderer } from '../src/ui/renderer.ts';

const member = 'Task-CoordinateAuth';
const plain = () => ({ style: (_tokens: string | undefined, value: string) => value, symbols: currentTheme().symbols });
function terminal(tickets: { id: string; title: string; brief: string }[], readJobs: () => AsyncJobSnapshot | null = () => null) {
  let refresh: (now: number) => void = () => {};
  let repaint = 0;
  let stopped = 0;
  let closed = false;
  const size = { columns: 124, rows: 26 };
  let reads = 0;
  const panel = createPanelRenderer({
    tabs: ['Executions'],
    sample() {
      if (reads) return;
      reads++;
      return { members: [member], goal: 'Testing', state: { text: 'Running', tone: 'accent' },
        data: () => ({ empty: 'No tickets', rows: tickets.map(t => ({ key: t.id, title: t.id + ' ' + t.title, detail: () => [t.title, t.brief] })) }) };
    },
  }, { size: () => size, requestRender: () => { repaint++; } },
    plain, () => { closed = true; }, readJobs,
    callback => { refresh = callback; return () => { stopped++; }; },
  );
  return {
    size, panel, get reads() { return reads; },
    tick(now = Date.now()) { refresh(now); },
    key(raw: string) { panel.handleInput!(raw); },
    screen() { return panel.render(size.columns).join('\n'); },
    get repaint() { return repaint; },
    get stopped() { return stopped; },
    get closed() { return closed; },
  };
}

test('narrow layout filters, expands, scrolls evidence, and reflows without terminal injection', () => {
  const tickets = [{ id: 'TK01', title: 'Other', brief: 'Earlier ticket' }, {
    id: 'TK99', title: '关键\x1b]52;c;EXFIL\x07任务\u202e🚀',
    brief: `${'这是必须完整可读的长文本和汉字🚀。'.repeat(25)}最终内容标记`,
  }];
  const term = terminal(tickets);
  Object.assign(term.size, { columns: 42, rows: 12 });
  term.key('/');
  term.key('\x1b[200~关键任务\x1b[201~');
  term.key('\r');
  expect(term.screen()).toContain('1 条');
  expect(term.screen()).toContain('TK99');
  expect(term.screen()).not.toContain('TK01');
  term.key('\r');
  expect(term.screen()).toContain('详情');
  expect(term.screen()).toContain('关键任务🚀');
  expect(term.screen()).not.toMatch(/EXFIL|[\x1b\x07\u202e]/);
  const beforeScroll = term.screen();
  term.key('\x1b[6~');
  expect(term.screen()).toContain('TK99 关键任务🚀');
  expect(term.screen()).not.toBe(beforeScroll);
  expect(term.screen()).not.toContain('详情 1–');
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
  Object.assign(term.size, { columns: 84, rows: 14 });
  expect(term.screen()).toContain('Executions');
  term.key('\x1b');
  expect(term.closed).toBe(false);
  expect(term.screen()).toContain('TK01');
  term.key('\x1b');
  term.panel.dispose!();
  expect(term.closed).toBe(true);
  expect(term.stopped).toBe(1);
});

test('theme changes repaint the selected plan, grouped rows and native symbols at the actual terminal width', () => {
  const json = currentTheme().json;
  let theme = createTheme(json, { symbolPreset: 'nerd' });
  const size = { columns: 106, rows: 14 };
  const records = Array.from({ length: 12 }, (_, i) => ({
    key: String(i), group: `小组 ${Math.floor(i / 2)}`, title: `Expert-${i}`, subtitle: '筛选和回归验证',
    status: '执行中', tone: 'accent' as const, preferred: i === 3,
    preview: () => [
      { text: '执行计划', kind: 'section' as const, progress: { done: 1, total: 2 } },
      { text: '复现问题', kind: 'completed' as const, tone: 'success' as const },
      { text: '修复状态', kind: 'in_progress' as const, tone: 'accent' as const },
    ],
    detail: () => [`核验专家 ${i}`],
  }));
  const view = createPanelRenderer({
    tabs: ['成员', '任务', '变更', '交付', '记录'],
    sample: () => ({ members: [], goal: '目标', state: { text: '进行中', tone: 'accent' },
      data: () => ({ empty: '', rows: records }) }),
  }, { size: () => size, requestRender() {} }, () => theme, () => {}, () => null, () => () => {});
  const screen = () => {
    const rows = view.render(size.columns);
    expect(rows).toHaveLength(size.rows);
    for (const row of rows) expect(visibleWidth(row)).toBeLessThanOrEqual(size.columns);
    return stripVTControlCharacters(rows.join('\n'));
  };
  try {
    expect(screen()).toContain(theme.symbols.symbol('checkbox.checked') + ' 复现问题');
    expect(screen()).toContain('1 / 2');
    for (const preset of ['ascii', 'unicode'] as const) {
      theme = createTheme(json, { symbolPreset: preset });
      expect(screen()).toContain(theme.symbols.symbol('checkbox.unchecked') + ' 修复状态');
    }
    theme = createTheme({ ...json, symbols: { overrides: { 'checkbox.checked': '[ok]', 'icon.agents': 'team' } } });
    expect(screen()).toContain('[ok] 复现问题');
    expect(screen()).toContain('team 成员');
    view.handleInput!('\r');
    expect(screen()).toContain('核验专家 3');
    view.handleInput!('\x1b');
    view.handleInput!('\x1b[F');
    for (const columns of [90, 89, 48, 32]) {
      size.columns = columns;
      expect(screen()).toContain('Expert-11');
      expect(screen()).toContain('小组 5');
    }
  } finally { view.dispose!(); }
});

test('heartbeat updates observed job activity and elapsed time without re-reading board progress', () => {
  const now = Date.now();
  let running: AsyncJobSnapshot['running'] = [
    { id: member, label: member, type: 'task', status: 'running', startTime: now - 2000 },
    { id: 'Unrelated', label: 'Unrelated', type: 'task', status: 'running', startTime: now - 2000 },
  ];
  const term = terminal([],
    () => ({ running, recent: [], delivery: { queued: 0, delivering: false, pendingJobIds: [] } }));
  expect(term.screen()).toMatch(/本会话活跃作业 1 \/ 最长 \d+ 秒/);
  term.tick(now + 12000);
  expect(term.screen()).toContain('本会话活跃作业 1 / 最长 14 秒');

  running = running.slice(1);
  term.tick(now + 13200);
  expect(term.screen()).toContain('本会话未观测到成员运行');
  expect(term.reads).toBe(1);
  term.panel.dispose!();
});

test('a committed signal refreshes the open panel and session abort stops later callbacks', async () => {
  const root = mkdtempSync(join(tmpdir(), 'conductor-panel-signals-'));
  const writer = openWorkspaceStore(root);
  const reader = openWorkspaceStore(root);
  const lifetime = new AbortController();
  try {
    writer.start('Verify event-driven reads');
    const lease = writer.claimCoordinator('owner', board => { board.hostMainSid = 'panel-main'; });
    let samples = 0;
    const source = sharedPanelSource(reader, undefined, { mainSid: 'panel-main' });
    const updated = Promise.withResolvers<void>();
    const panel = createPanelRenderer({ ...source, sample(nativeOnly) { samples++; return source.sample(nativeOnly); } }, {
      size: () => ({ columns: 72, rows: 24 }), requestRender: updated.resolve,
    }, plain, () => {}, () => null, refresh =>
      reader.watchSignals(signal => {
        if (signal.type === 'board') refresh(Date.now());
      }), lifetime.signal);
    expect(panel.render(72).join('\n')).not.toContain('已暂停');
    writer.mutate(board => { board.paused = true; }, lease);
    await updated.promise;
    expect(panel.render(72).join('\n')).toContain('已暂停');
    lifetime.abort();
    const readsAtAbort = samples;
    const committed = Promise.withResolvers<void>();
    const stop = writer.watchSignals(signal => {
      if (signal.type === 'board') committed.resolve();
    });
    try {
      writer.mutate(board => { board.paused = false; }, lease);
      await committed.promise;
      expect(samples).toBe(readsAtAbort);
    } finally { stop(); }
  } finally {
    lifetime.abort();
    reader.close();
    writer.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Main lands on an open team, switches to a retained team, cancels the picker and can open by name', async () => {
  const root = mkdtempSync(join(tmpdir(), 'conductor-panel-project-'));
  const alpha = openNamedTeam(root, 'Build', 'Implement search', 'Make browsing faster');
  const beta = openNamedTeam(root, 'Review', 'Verify the results', 'Report only');
  const project = openWorkspaceStore(root);
  try {
    const { goalId: alphaId } = alpha.view().workspace!;
    const { goalId: betaId, runEpoch } = beta.view().workspace!;
    alpha.mutate(board => { board.goalPlan = { revision: 2, text: 'Fix search ordering', conditions: [] }; });
    beta.mutate(board => {
      board.closed = true;
      board.workspace!.coordinatorLaunch = { id: 'temporary-lease-marker', runEpoch, parent: 'Main', member: 'Review-29',
        callId: 'fixture', itemIndex: 0, phase: 'settled', failure: 'Mount could not open' };
    });
    const commands = new Map<string, Parameters<ExtensionAPI['registerCommand']>[1]>();
    registerSharedPanel({ registerCommand: (name, command) => { commands.set(name, command); } },
      (_ctx, id) => id === alphaId ? alpha : id === betaId ? beta : project, { teams: () => listTeams(root) });
    const panels: ExtensionRows[] = [];
    const ctx = { cwd: root, agent: { kind: 'main', depth: 0 }, hasUI: true, mode: 'tui',
      sessionManager: { getSessionId: () => 'different-main' }, getAsyncJobSnapshot: () => null, ui: {
        theme: plain(),
        notify: (message: string) => { throw new Error(message); },
        custom: (create: (host: unknown, theme: unknown, bindings: unknown, done: (result: unknown) => void) => ExtensionRows) => {
          const { promise, resolve } = Promise.withResolvers<unknown>();
          panels.push(create({ size: () => ({ columns: 104, rows: 26 }), requestRender() {} }, null, null, resolve));
          return promise;
        },
      },
    } as unknown as ExtensionCommandContext;
    const handler = commands.get('team')!.handler;
    const opened = handler('', ctx);
    const screen = (view: ExtensionRows) => view.render(104).join('\n');
    const first = panels[0]!;
    expect(screen(first)).toContain('Build · Fix search ordering');
    expect(screen(first)).toMatch(/成员.*任务.*变更.*交付.*记录.*切换团队/);
    first.handleInput!('t');
    await Promise.resolve();
    const overview = panels[1]!;
    for (const width of [54, 104]) {
      const picker = overview.render(width).join('\n');
      expect(picker).not.toMatch(/Make browsing faster|Report only|Implement search/);
      expect(picker).toContain('Fix search ordering');
      expect(picker).toContain('Verify the results');
    }
    overview.handleInput!('/Review\r');
    overview.handleInput!('\r');
    await Promise.resolve();
    const detail = panels[2]!;
    expect(screen(detail)).toContain('Review · Verify the results');
    expect(screen(detail)).toContain('Mount could not open');
    expect(screen(detail)).not.toMatch(/temporary-lease-marker|Review-29|Implement search/);
    detail.handleInput!('t');
    await Promise.resolve();
    expect(screen(panels[3]!)).toContain('团队总览');
    panels[3]!.handleInput!('\x1b');
    await Promise.resolve();
    expect(screen(panels[4]!)).toContain('Review · Verify the results');
    panels[4]!.handleInput!('\x1b');
    await opened;
    const direct = handler('Build', ctx);
    expect(screen(panels[5]!)).toContain('Build · Fix search ordering');
    panels[5]!.handleInput!('\x1b');
    await direct;
  } finally {
    beta.close(); alpha.close(); project.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Main opens per-team rosters and sees contactability change without leaving the roster', async () => {
  const root = mkdtempSync(join(tmpdir(), 'conductor-panel-directory-'));
  const build = openNamedTeam(root, 'Build', 'Implement search', 'Make browsing faster');
  const review = openNamedTeam(root, 'Review', 'Verify the results', 'Make browsing faster');
  const project = openWorkspaceStore(root);
  const lifetime = new AbortController();
  try {
    const buildId = build.view().workspace!.goalId;
    const reviewId = review.view().workspace!.goalId;
    let jobChanged: (() => void) | undefined;
    let reachable = true;
    let handler!: Parameters<ExtensionAPI['registerCommand']>[1]['handler'];
    registerSharedPanel({ registerCommand: (_name, command) => { handler = command.handler; } },
      (_ctx, id) => id === buildId ? build : id === reviewId ? review : project, {
        teams: () => listTeams(root),
        lifetime: lifetime.signal,
        watchJobs(refresh) {
          jobChanged = refresh;
          return () => { jobChanged = undefined; };
        },
        directoryTeam(board) {
          const teamId = board.workspace!.goalId;
          return teamId === buildId ? {
            teamId, goal: board.goal, status: 'running',
            coordinator: { member: 'BuildLead', role: '搜索架构师', task: '协调索引交付', status: 'running', address: 'agent://BuildLead' },
            experts: [
              { member: 'Backend', role: 'API 工程师', task: board.paused ? '等待新的验收条件' : '保留 ExactID\n保持原有大小写',
                status: reachable ? 'idle' : 'parked', address: reachable ? 'agent://BuildLead.Backend' : undefined },
              { member: 'Data', role: '数据工程师', status: 'done' },
            ],
          } : {
            teamId, goal: board.goal, status: 'offline',
            experts: [{ member: 'QA', role: '质量评审员', task: '校验索引', status: 'blocked' }],
          };
        },
      });
    const panels: ExtensionRows[] = [];
    let repaint = () => {};
    const ctx = { cwd: root, agent: { kind: 'main', depth: 0 }, hasUI: true, mode: 'tui',
      sessionManager: { getSessionId: () => 'panel-main' }, getAsyncJobSnapshot: () => null, ui: {
        theme: plain(),
        notify: (message: string) => { throw new Error(message); },
        custom: (create: (host: unknown, theme: unknown, bindings: unknown, done: (result: unknown) => void) => ExtensionRows) => {
          const { promise, resolve } = Promise.withResolvers<unknown>();
          panels.push(create({ size: () => ({ columns: 54, rows: 28 }), requestRender: () => repaint() }, null, null, resolve));
          return promise;
        },
      },
    } as unknown as ExtensionCommandContext;

    const opened = handler('Build', ctx);
    const detail = panels[0]!;
    const screen = (view: ExtensionRows) => view.render(54).join('\n');
    expect(screen(detail)).toMatch(/BuildLead[\s\S]*Backend[\s\S]*Data/);
    detail.handleInput!('\r');
    expect(screen(detail)).toContain('角色：搜索架构师');
    expect(screen(detail)).toContain('当前目标：Implement search');
    expect(screen(detail)).toContain('启动派工：协调索引交付');
    expect(screen(detail)).toContain('地址：agent://BuildLead\n');
    detail.handleInput!('\x1b');
    detail.handleInput!('\x1b[B\r');
    const roster = screen(detail);
    expect(roster).toContain('角色：API 工程师');
    expect(roster).toContain('任务：保留 ExactID\n保持原有大小写');
    expect(roster).toContain('状态：空闲');
    expect(roster).toContain('地址：agent://BuildLead.Backend');
    expect(roster).not.toContain('质量评审员');

    reachable = false;
    jobChanged!();
    await Promise.resolve();
    expect(screen(detail)).toContain('状态：暂驻');
    expect(screen(detail)).toContain('联系：未确认可联系');
    expect(screen(detail)).not.toContain('BuildLead.Backend');

    const updated = Promise.withResolvers<void>();
    repaint = updated.resolve;
    build.mutate(board => { board.paused = true; });
    await updated.promise;
    expect(screen(detail)).toContain('任务：等待新的验收条件');
    expect(screen(detail)).not.toContain('保留 ExactID');

    detail.handleInput!('\x1b');
    detail.handleInput!('\x1b[B\r');
    expect(screen(detail)).toContain('角色：数据工程师');
    expect(screen(detail)).toContain('状态：已完成');
    expect(screen(detail)).not.toContain('地址：');
    detail.handleInput!('t');
    await Promise.resolve();
    panels[1]!.handleInput!('/Review\r');
    panels[1]!.handleInput!('\r');
    await Promise.resolve();
    const other = panels[2]!;
    other.handleInput!('/QA\r');
    other.handleInput!('\r');
    expect(screen(other)).toContain('角色：质量评审员');
    expect(screen(other)).toContain('状态：受阻');
    expect(screen(other)).toContain('联系：未确认可联系');
    expect(screen(other)).not.toMatch(/BuildLead|地址：/);
    other.handleInput!('\x1b');
    other.handleInput!('\x1b');
    other.handleInput!('\x1b');
    await opened;
  } finally {
    lifetime.abort();
    review.close(); build.close(); project.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('an open narrow team panel shows preparation, cancellation, pending cleanup and settlement without an expert attempt', () => {
  const root = mkdtempSync(join(tmpdir(), 'conductor-panel-jobs-'));
  const store = openWorkspaceStore(root);
  try {
    store.start('Verify an interrupted launch');
    const lease = store.claimCoordinator('owner');
    store.mutate(board => { board.workspace!.coordinatorMember = 'SearchLead'; }, lease);
    const now = Date.now();
    store.editPreparations(lease, rows => rows.push({
      id: 'preparation', goalId: lease.goalId, runEpoch: lease.runEpoch, parentSid: lease.session, ownerId: 'SearchLead',
      callId: 'original-call', member: 'SearchLead.Peer', itemIndex: 0, name: 'Peer', role: 'expert', group: 'Search',
      phase: 'preparing', stage: 'restore:opening', requestedAt: now - 32_000, progressAt: now - 31_000, waitMs: 5000,
      native: { id: 'native-peer', ownerId: 'SearchLead', generation: 2, status: 'running' },
      outstanding: ['waiter', 'group-restore', 'native-job'],
      blocker: { kind: 'timeout', reason: 'No restore progress observed.', next: 'Inspect the original job.', at: now - 1000 },
    }));
    let refresh = (_now: number) => {};
    const panel = createPanelRenderer(sharedPanelSource(store), {
      size: () => ({ columns: 72, rows: 24 }), requestRender() {},
    }, plain, () => {}, () => ({ running: [], recent: [],
      delivery: { queued: 0, delivering: false, pendingJobIds: [] } }),
    callback => { refresh = callback; return () => {}; });
    try {
      const key = (value: string) => panel.handleInput!(value);
      const screen = () => panel.render(72).join('\n');
      key('5');
      expect(screen()).toContain('原生任务');
      expect(screen()).toContain('Peer');
      key('/Peer\r');
      key('\r');
      expect(screen()).toContain('准备中，尚未接入');
      expect(screen()).toContain('原因：No restore progress observed.');
      expect(screen()).toContain('下一步：Inspect the original job.');
      expect(screen()).toContain('已记录等待：5 秒');
      expect(screen()).not.toContain('执行编号：');
      const unverified = store.read((board, db) => createSharedPanelData(board, db, undefined, undefined, 'stopped')(4)!);
      expect(unverified.rows.find(row => row.title === '原生任务')?.detail().join(' ')).toContain('准备 0 · 接入 0');
      expect(unverified.rows.find(row => row.title === 'Peer')?.detail()).toContain('状态：待核实');
      store.editPreparations(lease, ([job]) => {
        job!.cancelRequestedAt = now;
        job!.waitEndedAt = now;
        job!.phase = 'cleaning';
        job!.stage = 'draining';
        job!.outstanding = ['native-job', 'group-restore'];
      });
      refresh(now + 1);
      expect(screen()).toContain('已请求取消，等待确认');
      expect(screen()).not.toContain('下一步：Inspect the original job.');
      store.editPreparations(lease, ([job]) => {
        job!.native = { ...job!.native!, status: 'cancelled', endTime: now + 2 };
        job!.outstanding = ['group-restore'];
      });
      refresh(now + 2);
      expect(screen()).toContain('清理中，尚未确认资源释放');
      expect(screen()).toContain('观测状态：已取消');
      expect(screen()).toContain('未结资源：小组恢复');
      expect(screen()).not.toContain('下一步：Inspect the original job.');
      store.editPreparations(lease, ([job]) => {
        job!.phase = 'settled';
        job!.stage = 'settled';
        job!.settledAt = now + 3;
        job!.outstanding = [];
      });
      refresh(now + 3);
      expect(screen()).toContain('已结束，未接入');
      expect(screen()).not.toContain('未结资源：');
      key('1');
      expect(screen()).toContain('SearchLead');
      expect(screen()).not.toContain('Peer');

      store.editPreparations(lease, rows => {
        const { goalId, runEpoch, parentSid, ownerId, group } = rows[0]!;
        rows.push({ id: 'woken-preparation', goalId, runEpoch, parentSid, ownerId, group,
          callId: 'woken-original-call', member: 'SearchLead.Woken', itemIndex: 0, name: 'Woken', role: 'expert',
          phase: 'cleaning', stage: 'draining', requestedAt: now, progressAt: now + 4, admittedAt: now + 1,
          cancelRequestedAt: now + 4, outstanding: ['child', 'native-job'],
          native: { id: 'initial-spawn', ownerId, generation: 2, status: 'completed', endTime: now + 2 },
          cancelledJob: { id: 'wake-turn', ownerId, generation: 7, status: 'running' },
        });
      });
      const wakeRow = () => store.read((board, db) => createSharedPanelData(board, db)(4)!.rows.find(row => row.title === 'Woken')!);
      const running = wakeRow();
      expect(running.detail()).toContain('状态：已请求取消，等待确认');
      expect(running.detail()).toEqual(expect.arrayContaining([
        '取消对象：wake-turn · 第 7 代 · 所有者 SearchLead',
        '取消对象状态：执行中',
        '原始原生作业：initial-spawn · 第 2 代 · 所有者 SearchLead',
        '原作业状态：已完成',
      ]));
      store.editPreparations(lease, rows => {
        const job = rows[1]!;
        job.cancelledJob = { ...job.cancelledJob!, status: 'cancelled', endTime: now + 5 };
        job.outstanding = ['child'];
      });
      const cleaning = wakeRow();
      expect(cleaning.detail()).toContain('状态：清理中，尚未确认资源释放');
      expect(cleaning.detail()).toContain('取消对象状态：已取消');
      expect(cleaning.detail()).toContain('未结资源：子会话');
    } finally { panel.dispose!(); }
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});
