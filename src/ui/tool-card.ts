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

export function progressMeter(theme: CardTheme, done: number, total: number, width: number) {
  const count = `${done}/${total}`;
  const filled = theme.symbols.symbol('progress.filled'), empty = theme.symbols.symbol('progress.empty');
  const cells = Math.max(visibleWidth(filled), visibleWidth(empty));
  const slots = cells && filled && empty ? Math.min(total, 12, Math.floor((width - count.length - 2) / cells)) : 0;
  if (slots < Math.min(total, 3) || !slots) return count;
  const n = Math.floor(slots * done / total);
  return `${theme.style('success', filled.repeat(n))}${theme.style('dim', empty.repeat(slots - n))}  ${count}`;
}

export function paintBlocks(blocks: readonly CardBlock[], rows: string[], theme: CardTheme, width: number, expanded: boolean, start = 0) {
  if (width <= 0) return;
  const clip = (value: string, size = width, pad = false) => truncate(value, size, theme.symbols.ellipsis, pad);
  const paint = (cell: Cell) => {
    if (typeof cell === 'string') return cell;
    const value = cell.icon ? glyphText(theme.symbols.symbol(cell.icon), cell.text) : cell.text;
    return cell.style ? theme.style(cell.style, value) : value;
  };
  for (let index = start; index < blocks.length; index++) {
    const block = blocks[index]!;
    if (block.kind === 'line') {
      const inset = Math.min(block.inset ?? 0, Math.floor(width / 4));
      const branch = block.branch && theme.symbols.symbol(block.branch);
      const prefix = ' '.repeat(inset) + (branch ? theme.style('dim', branch + ' ') : '');
      const value = paint(block.cell);
      if ((expanded || block.wrap) && visibleWidth(prefix + value) > width) {
        const indent = visibleWidth(prefix);
        const parts = wrap(value, Math.max(2, width - indent));
        for (const [i, part] of parts.entries()) rows.push(clip((i ? ' '.repeat(indent) : prefix) + part));
      } else rows.push(clip(prefix + value));
    } else if (block.kind === 'progress') {
      const title = theme.style('strong accent', block.title);
      const meter = progressMeter(theme, block.done, block.total, width - visibleWidth(title) - 2);
      rows.push(clip(`${title}  ${meter}`));
    } else if (block.rows.length) {
      const gap = '  ';
      const minimum = block.columns.reduce((sum, [name, size]) => sum + Math.max(visibleWidth(name), size), 0) + gap.length * (block.columns.length - 1);
      if (width < minimum) {
        // On a narrow terminal, label and stack instead of dropping a column.
        for (const cells of block.rows) {
          const first = paint(cells[0] ?? '');
          if (expanded && width > 1) rows.push(...wrap(first, width));
          else rows.push(clip(first));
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
        const row = (cells: readonly string[]) => widths.map((size, i) => clip(cells[i] ?? '', size, i < widths.length - 1)).join(gap);
        rows.push(theme.style('muted', row(block.columns.map(([name]) => name))));
        const rule = theme.symbols.box.horizontal;
        if (visibleWidth(rule) === 1) rows.push(theme.style('dim', rule.repeat(width)));
        for (const cells of block.rows) {
          const values = cells.map(paint);
          if (!expanded || values.every((cell, i) => visibleWidth(cell) <= widths[i]!)) {
            rows.push(row(values));
            continue;
          }
          const columns = widths.map((size, i) => wrap(values[i] ?? '', size));
          const height = Math.max(...columns.map(column => column.length));
          for (let i = 0; i < height; i++) rows.push(row(columns.map(column => column[i] ?? '')));
        }
      }
    }
  }
}

