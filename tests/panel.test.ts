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

test('Main opens a retained team by stable ID and returns to the project overview', async () => {
  const root = mkdtempSync(join(tmpdir(), 'conductor-panel-project-'));
  const alpha = openNamedTeam(root, 'Build', 'Implement search', 'Make browsing faster');
  const beta = openNamedTeam(root, 'Review', 'Verify the results', 'Make browsing faster');
  const project = openWorkspaceStore(root);
  try {
    const { goalId: alphaId } = alpha.view().workspace!;
    const { goalId: betaId, runEpoch } = beta.view().workspace!;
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
    const overview = panels[0]!;
    const screen = (view: ExtensionRows) => view.render(104).join('\n');
    expect(screen(overview)).toContain('Make browsing faster');
    expect(screen(overview)).toContain('Implement search');
    expect(screen(overview)).toContain('Verify the results');
    overview.handleInput!('/Review\r');
    overview.handleInput!('\r');
    await Promise.resolve();
    const detail = panels[1]!;
    expect(screen(detail)).toContain('Review · Verify the results');
    expect(screen(detail)).toContain('Mount could not open');
    expect(screen(detail)).not.toMatch(/temporary-lease-marker|Review-29|Implement search/);
    detail.handleInput!('\x1b');
    await Promise.resolve();
    await Promise.resolve();
    expect(screen(panels[2]!)).toContain('团队总览');
    panels[2]!.handleInput!('\x1b');
    await opened;
    const direct = handler(alphaId, ctx);
    expect(screen(panels[3]!)).toContain('Build · Implement search');
    panels[3]!.handleInput!('\x1b');
    await direct;
  } finally {
    beta.close(); alpha.close(); project.close();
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
      expect(screen()).toContain('Preparing · Not admitted');
      expect(screen()).toContain('Reason: No restore progress observed.');
      expect(screen()).toContain('Next: Inspect the original job.');
      expect(screen()).toContain('Recorded wait: 5 s');
      expect(screen()).not.toContain('Execution:');
      const unverified = store.read((board, db) => createSharedPanelData(board, db, undefined, undefined, 'stopped')(4)!);
      expect(unverified.rows.find(row => row.title === '原生任务')?.detail().join(' ')).toContain('0 preparing · 0 admitted');
      expect(unverified.rows.find(row => row.title === 'Peer')?.detail()).toContain('State: Verification needed');
      store.editPreparations(lease, ([job]) => {
        job!.cancelRequestedAt = now;
        job!.waitEndedAt = now;
        job!.phase = 'cleaning';
        job!.stage = 'draining';
        job!.outstanding = ['native-job', 'group-restore'];
      });
      refresh(now + 1);
      expect(screen()).toContain('Cancellation requested · Pending confirmation');
      expect(screen()).not.toContain('Next: Inspect the original job.');
      store.editPreparations(lease, ([job]) => {
        job!.native = { ...job!.native!, status: 'cancelled', endTime: now + 2 };
        job!.outstanding = ['group-restore'];
      });
      refresh(now + 2);
      expect(screen()).toContain('Cleaning · Resource release not established');
      expect(screen()).toContain('Observed status: cancelled');
      expect(screen()).toContain('Outstanding: group-restore');
      expect(screen()).not.toContain('Next: Inspect the original job.');
      store.editPreparations(lease, ([job]) => {
        job!.phase = 'settled';
        job!.stage = 'settled';
        job!.settledAt = now + 3;
        job!.outstanding = [];
      });
      refresh(now + 3);
      expect(screen()).toContain('Settled · Not admitted');
      expect(screen()).not.toContain('Outstanding:');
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
      expect(running.detail()).toContain('State: Cancellation requested · Pending confirmation');
      expect(running.detail()).toEqual(expect.arrayContaining([
        'Cancellation target: wake-turn · Generation 7 · Owner SearchLead',
        'Cancellation target status: running',
        'Original native job: initial-spawn · Generation 2 · Owner SearchLead',
        'Original status: completed',
      ]));
      store.editPreparations(lease, rows => {
        const job = rows[1]!;
        job.cancelledJob = { ...job.cancelledJob!, status: 'cancelled', endTime: now + 5 };
        job.outstanding = ['child'];
      });
      const cleaning = wakeRow();
      expect(cleaning.detail()).toContain('State: Cleaning · Resource release not established');
      expect(cleaning.detail()).toContain('Cancellation target status: cancelled');
      expect(cleaning.detail()).toContain('Outstanding: child');
    } finally { panel.dispose!(); }
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});
