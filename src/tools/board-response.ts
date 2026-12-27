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

function outlineAttempt(attempt: unknown) {
  const outline = outlineRow(attempt, ['attemptId', 'goalRevision', 'stale']);
  if (!outline || !attempt || typeof attempt !== 'object') return undefined;
  const source = outlineRow(Reflect.get(attempt, 'roleSource'), ['kind', 'name', 'source', 'digest']);
  if (source?.kind && source.name) outline.roleSource = source;
  const pins: unknown = Reflect.get(attempt, 'conditionRevisions');
  if (pins && typeof pins === 'object' && !Array.isArray(pins)) {
    const entries = Object.entries(pins);
    // Never show a subset as if it were the entire set of condition pins.
    if (entries.length <= 3 && entries.every(([id]) => id.length <= 120)) outline.conditionRevisions = pins;
  }
  return outline;
}

export function boardResponse(projection: Record<string, unknown>, query: BoardDetailQuery,
  selectors?: Record<string, string | number | boolean | undefined>) {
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
      next: offset < contents.length ? { ...selectors, detailPath, detailOffset: offset, detailVersion: version } : null };
    return wire(result, JSON.stringify(result));
  }

  const summary: Record<string, unknown> = { continuation: {
    reason: prompt('events/board-detail-instructions'),
    fields: Object.keys(projection).filter(key => projection[key] !== undefined),
    next: { ...selectors, detailPath: [], detailOffset: 0, detailVersion: version },
  } };
  let remaining = textBudget - Buffer.byteLength(JSON.stringify(summary));
  const add = (key: string, value: unknown) => {
    if (value === undefined) return false;
    const bytes = Buffer.byteLength(JSON.stringify(key)) + Buffer.byteLength(JSON.stringify(value)) + 2;
    if (bytes > remaining) return false;
    remaining -= bytes;
    summary[key] = value;
    return true;
  };
  for (const key of ['workspace', 'paused', 'closed', 'goalRevision', 'controlMode', 'archiveId', 'format', 'total', 'nextCursor']) add(key, projection[key]);
  if (projection.supervision && typeof projection.supervision === 'object') {
    const current = outlineRow(Reflect.get(projection.supervision, 'current'), ['id', 'reason']);
    if (current) add('supervision', { current });
  }
  add('reportedGit', outlineRow(projection.reportedGit, ['state', 'commit', 'reportId', 'at', 'coordinator', 'goalRevision']));
  add('requiredChecks', outlineRows(projection.requiredChecks, ['name', 'scope', 'status', 'definitionDigest']));
  add('goal', projection.goal);
  add('goalPlan', outlineRow(projection.goalPlan, ['revision', 'text']));
  // A role preview must not turn a declared tool set into apparent OMP defaults.
  if (Array.isArray(projection.roles)) add('roles', projection.roles.slice(0, previewRows));
  add('completion', outlineRow(projection.completion, ['revision', 'completedAt']));
  add('feedback', outlineRows(projection.feedback, ['feedbackId', 'intent', 'disposition', 'executed', 'replied']));
  add('groups', outlineRows(projection.groups, ['groupId', 'name', 'state', 'head', 'syncedRev', 'workRev', 'planRev']));
  if (projection.members && typeof projection.members === 'object') {
    add('members', {
      coordinator: outlineRow(Reflect.get(projection.members, 'coordinator'), ['member', 'address']),
      experts: outlineRows(Reflect.get(projection.members, 'experts'), ['member', 'address', 'executionId', 'attemptId', 'groupId']),
    });
  }
  add('tickets', outlineRows(projection.tickets, ['id', 'name', 'groupId', 'title', 'assignee', 'recordStatus', 'recordRev', 'recordBy', 'migrationWarning']));
  const executions = outlineRows(projection.executions, ['executionId', 'name', 'groupId', 'status']);
  if (executions?.length && Array.isArray(projection.executions)) {
    const rows = projection.executions;
    const preview = executions.map((row, index) => {
      if (!row || index >= 3) return row;
      const execution = rows[index] as { active?: unknown; history?: unknown[] };
      const active = outlineAttempt(execution.active);
      if (active) return { ...row, active };
      const last = outlineAttempt(execution.history?.at(-1));
      return last ? { ...row, history: [last] } : row;
    });
    if (!add('executions', preview)) add('executions', executions);
  } else add('executions', executions);
  const planFields = ['member', 'group', 'executionId', 'ticket', 'revision', 'runEpoch', 'attemptId', 'historical'];
  add('plan', outlineRow(projection.plan, planFields));
  add('plans', outlineRows(projection.plans, planFields));
  add('ompTasks', outlineRows(projection.ompTasks, ['executionId', 'attemptId', 'member', 'status', 'stale', 'currentTool', 'toolCount']));
  add('handoffs', outlineRows(projection.handoffs, ['batchId', 'executionId', 'attemptId', 'groupId', 'outcome', 'goalRevision',
    'issuerSuperseded', 'sharedRev', 'realRev']));
  add('items', outlineRows(projection.items, ['seq', 'eventId', 'kind', 'batchId', 'targetRev']));
  add('commitments', outlineRows(projection.commitments, ['groupId', 'promiseId', 'output']));
  return wire(summary, JSON.stringify(summary));
}
