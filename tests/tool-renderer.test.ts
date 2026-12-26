import { expect, test } from 'bun:test';
import { stripVTControlCharacters } from 'node:util';
import { currentTheme } from '@oh-my-pi/pi-tui/theme/runtime';
import { ThemeSymbols } from '@oh-my-pi/pi-tui/theme/symbols';
import { visibleWidth } from '@oh-my-pi/pi-tui/text/width';
import { toolDisplay } from '../src/ui/tool-renderer.ts';
import { response } from '../src/tools/response.ts';

const compact = { expanded: false, isPartial: false };
const expanded = { ...compact, expanded: true };
const theme = currentTheme();
const plain = (rows: readonly string[]) => stripVTControlCharacters(rows.join('\n'));

test('a narrow board keeps scope, active work and safe expandable evidence across symbol presets', () => {
  const display = toolDisplay('board');
  const result = response({ workspace: { mode: 'isolated' }, groups: [{ groupId: 'api' }], ready: [], tickets: [
    { id: 'T1', title: '验证\x1b]52;c;EXFIL\x07接口\u202e', status: 'running', history: [{ report: { evidence: ['ok', 'final-proof'] } }] },
    { id: 'T2', title: '其他', status: 'ready' }, { id: 'T3', title: '第三项' }, { id: 'T4', title: '第四项' },
  ] });
  const before = structuredClone(result);
  for (const preset of ['unicode', 'nerd', 'ascii'] as const) {
    const palette = { symbols: new ThemeSymbols({ preset }), style: theme.style.bind(theme) };
    const call = display.renderCall({ groupId: 'api\n\x1b[2J' }, compact, palette);
    const view = display.renderResult(result, compact, palette);
    const detail = display.renderResult(result, expanded, palette);
    const short = plain(view.render(42));
    expect(plain(call.render(42))).toContain('团队看板  api');
    expect(short).toContain('执行中');
    expect(short).toContain('验证接口');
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

test('failed operations, native dispatch and historical receipts are not reported as delivery', () => {
  const job = toolDisplay('task').renderResult(response({ async: { state: 'running', jobId: 'Coordinator-7' },
    progress: [{ status: 'pending', id: 'Coordinator-7' }] }), compact, theme);
  expect(plain(job.render(60))).toMatch(/后台运行[\s\S]*Coordinator-7/);
  const blocked = toolDisplay('handoff').renderResult(response({ state: 'succeeded', disposition: 'blocked',
    reason: 'Needs a decision', nextActions: ['Resolve conflict'] }), compact, theme);
  expect(plain(blocked.render(60))).toMatch(/阻塞[\s\S]*Needs a decision[\s\S]*Resolve conflict/);
  const check = toolDisplay('review_check').renderResult(response({ exitCode: 2, observed: 'exit:2', output: 'Mismatch' }), compact, theme);
  expect(plain(check.render(60))).toMatch(/检查失败.*exit:2[\s\S]*Mismatch/);
  const receipt = toolDisplay('board_query').renderResult(response({ receipt: { state: 'succeeded', result: { disposition: 'published' } } }), compact, theme);
  expect(plain(receipt.render(60))).toContain('历史回执');
  const error = toolDisplay('ticket').renderResult({ isError: true, content: [{ type: 'text', text: 'Permission denied' }], details: {} }, compact, theme);
  expect(plain(error.render(60))).toContain('Permission denied');
  const delivery = toolDisplay('project').renderResult(response({ state: 'committed', targetRef: 'refs/heads/main', commit: '1bc285f900a78' }), compact, theme);
  expect(plain(delivery.render(60))).toMatch(/已提交到本地 Git.*main.*1bc285f900/);
});
