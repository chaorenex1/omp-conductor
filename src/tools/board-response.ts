import { digest } from '../baseline/baseline-git.ts';
import { prompt } from '../resources/prompts.ts';

// OMP elides a long tool result after serialization. Keep JSON below that boundary.
const textBudget = 24 * 1024;
const previewRows = 50;

export interface BoardDetailQuery {
  detailPath?: (string | number)[];
  detailOffset?: number;
  detailVersion?: string;
}

function wire(details: unknown, text: string) {
  return { content: [{ type: 'text' as const, text }], details };
}

function detailAt(projection: Record<string, unknown>, path: readonly (string | number)[]): unknown {
  let value: unknown = projection;
  for (const step of path) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, step)) throw new Error('No public board detail at that path.');
    value = Reflect.get(value, step);
  }
  if (value === undefined) throw new Error('No public board detail at that path.');
  return value;
}

function outlineRow(row: unknown, fields: readonly string[]) {
  if (!row || typeof row !== 'object') return undefined;
  const headline: Record<string, unknown> = {};
  for (const field of fields) {
    const value = Reflect.get(row, field);
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string' && value.length <= 120) headline[field] = value;
  }
  return headline;
}

function outlineRows(rows: unknown, fields: readonly string[]) {
  return Array.isArray(rows) ? rows.slice(0, previewRows).map(row => outlineRow(row, fields)) : undefined;
}

export function boardResponse(projection: Record<string, unknown>, query: BoardDetailQuery) {
  const text = JSON.stringify(projection);
  const { detailPath, detailOffset = 0, detailVersion } = query;
  if (detailPath === undefined && (query.detailOffset !== undefined || detailVersion)) throw new Error(prompt('events/board-detail-path-required'));
  if (detailOffset && !detailVersion) throw new Error(prompt('events/board-detail-version-required'));
  if (detailPath === undefined && Buffer.byteLength(text) <= textBudget) return wire(projection, text);
  const version = digest(text);
  if (detailPath !== undefined) {
    if (detailVersion && detailVersion !== version) throw new Error(prompt('events/board-detail-changed'));
    const value = detailAt(projection, detailPath);
    const contents = detailPath.length ? JSON.stringify(value) : text;
    const prefix = `{"version":"${version}","value":`;
    const suffix = ',"next":null}';
    if (detailOffset === 0 && prefix.length + Buffer.byteLength(contents) + suffix.length <= textBudget) {
      return wire({ version, value, next: null }, `${prefix}${contents}${suffix}`);
    }
    if (detailOffset >= contents.length) throw new Error('Board detail offset is outside this value.');
    // Each UTF-16 code unit can take up to six bytes after JSON escaping.
    const chunk = contents.slice(detailOffset, detailOffset + Math.floor((textBudget - 1024) / 6));
    const offset = detailOffset + chunk.length;
    const result = { version, format: 'json', offset: detailOffset, chunk,
      next: offset < contents.length ? { detailOffset: offset, detailVersion: version } : null };
    return wire(result, JSON.stringify(result));
  }

  const summary: Record<string, unknown> = { continuation: {
    reason: prompt('events/board-detail-instructions'),
    fields: Object.keys(projection).filter(key => projection[key] !== undefined),
    next: { detailPath: [], detailOffset: 0, detailVersion: version },
  } };
  let remaining = textBudget - Buffer.byteLength(JSON.stringify(summary));
  const add = (key: string, value: unknown) => {
    if (value === undefined) return;
    const bytes = Buffer.byteLength(JSON.stringify(key)) + Buffer.byteLength(JSON.stringify(value)) + 2;
    if (bytes > remaining) return;
    remaining -= bytes;
    summary[key] = value;
  };
  for (const key of ['workspace', 'paused', 'closed', 'controlMode', 'nextCursor', 'readCursor', 'unread']) add(key, projection[key]);
  if (projection.supervision && typeof projection.supervision === 'object') {
    const current = outlineRow(Reflect.get(projection.supervision, 'current'), ['id', 'status']);
    if (current) add('supervision', { current });
  }
  add('goal', projection.goal);
  add('freeze', outlineRow(projection.freeze, ['id', 'state', 'disposition', 'delivered', 'startingCommit', 'targetRef']));
  add('delivery', outlineRow(projection.delivery, ['state', 'stage', 'targetRef', 'parent', 'tree', 'commit', 'candidateCommit', 'closed']));
  add('groups', outlineRows(projection.groups, ['groupId', 'name', 'state', 'head', 'syncedRev', 'workRev', 'planRev']));
  add('tickets', outlineRows(projection.tickets, ['id', 'name', 'groupId', 'title', 'status', 'version', 'awaitSnapshot']));
  add('items', outlineRows(projection.items, ['seq', 'eventId', 'kind', 'batchId', 'targetRev']));
  if (Array.isArray(projection.ready)) add('ready', projection.ready.slice(0, previewRows));
  return wire(summary, JSON.stringify(summary));
}
