import type { ExtensionTheme } from '@oh-my-pi/pi-coding-agent';
import { padTo, truncate, visibleWidth, wrap } from '@oh-my-pi/pi-tui/text/width';
import { clean, safeText } from './text.ts';
import type { PanelLine, PanelRow, Tone } from './types.ts';

export type PanelTheme = Pick<ExtensionTheme, 'style' | 'symbols'>;
const tabIcons = ['icon.agents', 'icon.tag', 'tool.edit', 'icon.package', 'cmd.history'];
const statusKeys = { accent: 'running', muted: 'shadowed', warning: 'warning', success: 'success', error: 'error' };

/** Reserve space for status before clipping the variable-width label. */
export function pair(label: string, status: string, cells: number) {
  const left = cells - visibleWidth(status);
  if (!status || left < 5) return truncate(label, cells);
  return truncate(label, left - 1, '…', true) + ' ' + status;
}

export function tabBar(theme: PanelTheme, tabs: readonly string[], tab: number, cells: number) {
  for (const mode of ['icons', 'numbers', 'names']) {
    const bar = tabs.map((name, i) => {
      const icon = mode === 'icons' && theme.symbols.icon(tabIcons[i]!);
      const prefix = mode === 'names' ? '' : `${i + 1} `;
      return theme.style(i === tab ? 'strong accent underline' : 'muted', prefix + (icon ? icon + ' ' : '') + name);
    }).join(mode === 'icons' ? '   ' : '  ');
    if (visibleWidth(bar) <= cells) return bar;
  }
  return theme.style('accent strong', truncate(`${tab + 1}/${tabs.length} ${tabs[tab]}`, cells));
}

function marker(theme: PanelTheme, tone: Tone = 'muted') {
  const icon = theme.symbols.symbol(`status.${statusKeys[tone]}`);
  return icon ? icon + ' ' : '';
}

// A group heading is not a selectable row. Reinsert it at the top of a scrolled
// window and fit whole items above the cursor, without measuring the entire list.
export function listWindow(rows: PanelRow[], index: number, top: number, height: number) {
  const compact = height < 4;
  const cost = (item: PanelRow) => 1 + Number(!compact && !!item.subtitle);
  const heading = (i: number) => !compact && !!rows[i]?.group && rows[i]?.group !== rows[i - 1]?.group;
  const capacity = (start: number) => height - Number(!compact && !!rows[start]?.group);
  top = Math.min(index, top);
  let used = 0;
  for (let i = index; rows.length && i >= top; i--) {
    used += cost(rows[i]!);
    if (used > capacity(i)) return { top: Math.min(i + 1, index), compact, heading };
    if (heading(i)) used++;
  }
  return { top, compact, heading };
}

export function listLines(theme: PanelTheme, rows: PanelRow[], index: number, window: ReturnType<typeof listWindow>,
  cells: number, height: number, empty: string) {
  if (!rows.length) return [theme.style('muted', truncate(empty, cells))];
  const lines: string[] = [];
  for (let i = window.top; i < rows.length && lines.length < height; i++) {
    const item = rows[i]!;
    if (!window.compact && item.group && (i === window.top || window.heading(i))) {
      if (lines.length + 1 >= height) break;
      lines.push(theme.style('muted', truncate(clean(item.group), cells)));
    }
    const selected = index === i;
    const bg = selected ? ' selectedBg' : '';
    const icon = marker(theme, item.tone);
    const name = theme.style((selected ? 'accent strong' : 'strong') + bg, clean(item.title));
    const status = item.status ? theme.style((item.tone ?? 'muted') + bg, clean(item.status)) : '';
    const start = theme.style((item.tone ?? 'muted') + bg, icon);
    const line = pair(start + name, status, cells);
    lines.push(selected ? theme.style('selectedBg', padTo(line, cells)) : line);
    if (!window.compact && item.subtitle && lines.length < height) {
      const text = ' '.repeat(visibleWidth(icon)) + clean(item.subtitle);
      lines.push(theme.style('muted' + bg, truncate(text, cells, '…', selected)));
    }
  }
  return lines;
}

export function detailHeading(theme: PanelTheme, item: PanelRow, width: number) {
  const title = theme.style('accent strong', clean(item.title));
  const context = item.ref || item.group;
  const ref = context ? theme.style('muted', '  ' + clean(context)) : '';
  const state = item.status ? theme.style(item.tone ?? 'muted', marker(theme, item.tone) + clean(item.status)) : '';
  return pair(title + ref, state, width);
}

function progressBar(theme: PanelTheme, { done, total }: NonNullable<PanelLine['progress']>, width: number) {
  const count = `${done} / ${total}`;
  if (!total || width < 28) return count;
  const slots = Math.min(total, 12);
  const filled = Math.floor(slots * done / total);
  return theme.style('success', theme.symbols.symbol('progress.filled').repeat(filled)) +
    theme.style('dim', theme.symbols.symbol('progress.empty').repeat(slots - filled)) + '  ' + count;
}

function isStep(kind: PanelLine['kind']) {
  return kind === 'completed' || kind === 'pending' || kind === 'in_progress' || kind === 'abandoned';
}

export function previewLines(theme: PanelTheme, preview: PanelLine[], cells: number) {
  const lines: string[] = [];
  const { symbols } = theme;
  for (const [i, line] of preview.entries()) {
    const { kind, tone, progress } = line;
    const meta = line.meta ? clean(line.meta) : '';
    if (kind === 'section') {
      if (lines.length && preview[i - 1]?.kind !== 'section') lines.push('');
      const label = theme.style('accent strong', clean(line.text));
      const end = progress ? progressBar(theme, progress, cells) : theme.style('muted', meta);
      const rule = symbols.box.horizontal;
      const gap = cells - visibleWidth(label) - visibleWidth(end) - 2;
      const bar = gap > 0 && visibleWidth(rule) === 1 ? ' ' + theme.style('dim', rule.repeat(gap)) : '';
      lines.push(pair(label + bar, end, cells));
      continue;
    }
    let prefix = '';
    let style: string = tone ?? 'text';
    if (isStep(kind)) {
      const branch = symbols.symbol(isStep(preview[i + 1]?.kind) ? 'tree.branch' : 'tree.last');
      const check = symbols.symbol(kind === 'completed' ? 'checkbox.checked' : kind === 'abandoned' ? 'status.disabled' : 'checkbox.unchecked');
      prefix = (cells > 40 ? '  ' : '') + theme.style('dim', branch) + theme.style(style, ` ${check} `);
      if (kind === 'completed' || kind === 'abandoned') style += ' strike';
    } else if (kind === 'file') {
      prefix = theme.style('muted', symbols.icon('icon.file') + ' ');
      style = 'strong';
    }
    const indent = visibleWidth(prefix);
    const suffix = meta ? theme.style(tone ?? 'muted', meta) : '';
    const available = Math.max(2, cells - indent);
    const text = safeText(line.text);
    const parts = wrap(text, available);
    for (let n = 0; n < parts.length; n++) {
      const start = n === 0 ? prefix : ' '.repeat(indent);
      const body = start + theme.style(style, parts[n]!);
      if (suffix && n === parts.length - 1) {
        if (visibleWidth(body) + visibleWidth(suffix) + 1 <= cells) lines.push(pair(body, suffix, cells));
        else lines.push(body, ...wrap(suffix, Math.max(2, cells)));
      } else lines.push(body);
    }
  }
  return lines;
}
