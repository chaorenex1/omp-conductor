import type { ExtensionTheme } from '@oh-my-pi/pi-coding-agent';
import { truncate, visibleWidth, wrap } from '@oh-my-pi/pi-tui/text/width';
import { clean, safeText } from './text.ts';

export type CardTheme = Pick<ExtensionTheme, 'style' | 'symbols'>;
export type Fields = Record<string, unknown>;
export type Join = (...parts: string[]) => string;
export type Cell = string | { text: string; style?: string; icon?: string };
export type CardBlock =
  | { kind: 'line'; cell: Cell; inset?: number; wrap?: boolean; branch?: 'tree.branch' | 'tree.last' }
  | { kind: 'progress'; title: string; done: number; total: number }
  | { kind: 'table'; columns: readonly [string, number][]; rows: readonly Cell[][] };

export function fields(value: unknown): Fields {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
}
export function list(value: unknown): unknown[] { return Array.isArray(value) ? value : []; }
export function text(value: unknown): string {
  return typeof value === 'string' ? clean(value) : typeof value === 'number' ? String(value) : '';
}
// Do not collapse whitespace inside paths; spaces are part of a filename.
export function pathText(value: unknown) { return typeof value === 'string' ? safeText(value).replaceAll('\n', ' ') : ''; }
export const revision = (value: unknown) => text(value) ? `r${text(value)}` : '';
export function label(table: Readonly<Record<string, string>>, key: string) { return Object.hasOwn(table, key) ? table[key]! : key; }
export const glyphText = (glyph: string, value: string) => glyph && value ? `${glyph} ${value}` : glyph || value;
export const line = (cell: Cell, inset?: number): CardBlock => ({ kind: 'line', cell, inset });
export const heading = (value: string): CardBlock => line({ text: value, style: 'strong accent' });

export function paintBlocks(blocks: readonly CardBlock[], rows: string[], theme: CardTheme, width: number, expanded: boolean) {
  if (width <= 0) return;
  const clip = (value: string, size = width, pad = false) => truncate(value, size, theme.symbols.ellipsis, pad);
  const paint = (cell: Cell) => {
    if (typeof cell === 'string') return cell;
    const value = cell.icon ? glyphText(theme.symbols.symbol(cell.icon), cell.text) : cell.text;
    return cell.style ? theme.style(cell.style, value) : value;
  };
  for (const block of blocks) {
    if (block.kind === 'line') {
      const inset = Math.min(block.inset ?? 0, Math.floor(width / 4));
      const branch = block.branch && theme.symbols.symbol(block.branch);
      const prefix = branch ? theme.style('dim', branch + ' ') : ' '.repeat(inset);
      const value = paint(block.cell);
      if (expanded && block.wrap) {
        const indent = visibleWidth(prefix);
        const parts = wrap(value, Math.max(2, width - indent));
        for (const [i, part] of parts.entries()) rows.push(clip((i ? ' '.repeat(indent) : prefix) + part));
      } else rows.push(clip(prefix + value));
    } else if (block.kind === 'progress') {
      const title = theme.style('strong accent', `${block.done}/${block.total}${block.title ? `  ${block.title}` : ''}`);
      const filled = theme.symbols.symbol('progress.filled'), empty = theme.symbols.symbol('progress.empty');
      const cellWidth = Math.max(visibleWidth(filled), visibleWidth(empty));
      const slots = cellWidth ? Math.min(block.total, 12, Math.floor((width - visibleWidth(title) - 2) / cellWidth)) : 0;
      const done = slots > 0 ? Math.floor(slots * block.done / block.total) : 0;
      rows.push(clip(slots > 0 ? `${title}  ${theme.style('success', filled.repeat(done))}${theme.style('dim', empty.repeat(slots - done))}` : title));
    } else if (block.rows.length) {
      const gap = '  ';
      const minimum = block.columns.reduce((sum, [name, size]) => sum + Math.max(visibleWidth(name), size), 0) + gap.length * (block.columns.length - 1);
      if (width < minimum) {
        // On a narrow terminal, label and stack instead of dropping a column.
        for (const cells of block.rows) {
          rows.push(clip(paint(cells[0] ?? '')));
          for (let i = 1; i < block.columns.length; i++) {
            const cell = cells[i];
            if (!cell || typeof cell !== 'string' && !cell.text) continue;
            const value = `${theme.style('muted', block.columns[i]![0])} ${paint(cell)}`;
            const prefix = width >= 12 ? '  ' : '';
            if (expanded) {
              for (const part of wrap(value, Math.max(2, width - prefix.length))) rows.push(clip(prefix + part));
            } else rows.push(clip(prefix + value));
          }
        }
      } else {
        // The first column carries identity; give it any remaining cells.
        const widths = block.columns.map(([name, size]) => Math.max(visibleWidth(name), size));
        let extra = width - minimum;
        for (let i = 1; i < widths.length && extra > 0; i++) {
          let desired = widths[i]!;
          for (const row of block.rows) {
            const cell = row[i] ?? '';
            desired = Math.max(desired, visibleWidth(paint(cell)));
          }
          const added = Math.min(desired - widths[i]!, Math.floor(extra / 2));
          widths[i]! += added;
          extra -= added;
        }
        widths[0]! += extra;
        const row = (cells: readonly Cell[]) => widths.map((size, i) => clip(paint(cells[i] ?? ''), size, i < widths.length - 1)).join(gap);
        rows.push(row(block.columns.map(([name]) => ({ text: name, style: 'muted' }))));
        for (const cells of block.rows) rows.push(row(cells));
      }
    }
  }
}

export function detailRows(value: unknown, theme: CardTheme, width: number, rows: string[], depth = 0) {
  if (width <= 0) return;
  const indent = ' '.repeat(Math.min(depth * 2 + 2, Math.floor(width / 3)));
  const available = Math.max(2, width - indent.length);
  for (const [key, item] of Object.entries(Array.isArray(value) ? value : fields(value))) {
    if (item === undefined) continue;
    const prefix = theme.style('muted', `${clean(key)}: `);
    const array = Array.isArray(item);
    const nested = item !== null && typeof item === 'object';
    const inline = array && item.every(v => typeof v === 'string' || typeof v === 'number');
    const body = inline ? item.map(v => safeText(String(v))).join(', ') || '[]'
      : nested ? array ? `[${item.length}]` : Object.keys(item).length ? '' : '{}' : safeText(String(item));
    for (const part of wrap(prefix + body, available)) rows.push(truncate(indent + part, width, theme.symbols.ellipsis));
    if (nested && !inline) detailRows(item, theme, width, rows, depth + 1);
  }
}
