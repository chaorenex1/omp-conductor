import { expect, test } from 'bun:test';
import type { AsyncJobSnapshot } from '@oh-my-pi/pi-coding-agent';
import { createPanelRenderer } from '../src/ui/renderer.ts';

const member = 'Task-CoordinateAuth';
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
    { style: (_tokens, value) => value }, () => { closed = true; }, readJobs,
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
  Object.assign(term.size, { columns: 84, rows: 14 });
  expect(term.screen()).toContain('1 Executions');
  term.key('\x1b');
  term.panel.dispose!();
  expect(term.closed).toBe(true);
  expect(term.stopped).toBe(1);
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
  expect(term.screen()).toContain('本会话未检测到团队活跃作业');
  expect(term.reads).toBe(1);
  term.panel.dispose!();
});
