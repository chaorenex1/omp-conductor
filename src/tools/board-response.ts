import { createHash } from 'node:crypto';
import type { RecordEntry } from '../planning/model.ts';
import { prompt } from '../resources/prompts.ts';

// OMP elides a long tool result after serialization. Keep JSON below that boundary.
const textBudget = 24 * 1024;
const previewRows = 50;
const escapedControls = [8, 9, 10, 12, 13];

export interface BoardDetailQuery {
  detailPath?: (string | number)[];
  detailOffset?: number;
  detailVersion?: string;
}

type Selectors = Record<string, string | number | boolean | undefined>;
type ReportSelectors = { action: 'report'; teamName?: string } & ({ executionId: string; attemptId: string } | { batchId: string });
type BoardReportDetail = ReportSelectors & { detailPath: string[]; detailOffset: number; detailVersion: string };
function versionFor(text: string, selectors?: Selectors, scope?: string) {
  const entries = Object.entries({ ...selectors, action: selectors?.action ?? 'view' })
    .filter(([, value]) => value !== undefined).sort(([a], [b]) => a.localeCompare(b));
  return createHash('sha256').update(JSON.stringify([scope, entries])).update('\n').update(text).digest('hex');
}

export function boardReportDetail(report: NonNullable<RecordEntry['report']>, selectors: ReportSelectors, scope: string): BoardReportDetail {
  const digest = report.detail?.digest ?? createHash('sha256').update(JSON.stringify(report)).digest('hex');
  return { ...selectors, detailPath: ['report'], detailOffset: 0, detailVersion: versionFor(digest, selectors, scope) };
}

function wire(details: Record<string, unknown>, text: string, sampledAt?: number) {
  if (sampledAt !== undefined) {
    const prefix = `{"sampledAt":${sampledAt}`;
    text = text === '{}' ? `${prefix}}` : `${prefix},${text.slice(1)}`;
    details = { sampledAt, ...details };
  }
  if (Buffer.byteLength(text) > textBudget) throw new Error('Board detail selectors exceed the tool response budget.');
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

function previewText(value: unknown, limit: number) {
  if (typeof value === 'string') return value.length > limit ? `${value.slice(0, limit).toWellFormed()}…` : value;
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

function outlineJob(job: unknown) {
  if (!job || typeof job !== 'object') return undefined;
  const row = outlineRow(job, ['id', 'callId', 'member', 'name', 'group', 'runEpoch', 'phase', 'stage', 'executionId', 'attemptId', 'requestedAt', 'progressAt',
    'waitMs', 'cancelRequestedAt', 'cancelPending', 'admittedAt', 'settledAt', 'needsVerification']);
  if (!row) return undefined;
  if (Reflect.get(job, 'waitMs') === null) row.waitMs = null;
  const nativeFields = ['ownerId', 'id', 'generation', 'status', 'endTime'];
  row.native = outlineRow(Reflect.get(job, 'native'), nativeFields);
  row.cancelledJob = outlineRow(Reflect.get(job, 'cancelledJob'), nativeFields);
  const blocker = Reflect.get(job, 'blocker');
  const reason = blocker && typeof blocker === 'object' ? Reflect.get(blocker, 'reason') : undefined;
  const next = Reflect.get(job, 'next');
  if (typeof reason === 'string') row.blocker = { reason: reason.slice(0, 240) };
  if (typeof next === 'string') row.next = next.slice(0, 240);
  const outstanding = Reflect.get(job, 'outstanding');
  if (Array.isArray(outstanding)) row.outstanding = outstanding;
  return row;
}

function outlineAttempt(attempt: unknown) {
  const outline = outlineRow(attempt, ['attemptId', 'goalRevision', 'stale']);
  if (!outline || !attempt || typeof attempt !== 'object') return undefined;
  outline.reportDetail = Reflect.get(attempt, 'reportDetail');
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

function chunkEnd(text: string, start: number, budget: number) {
  let end = start;
  while (end < text.length) {
    const code = text.charCodeAt(end);
    const low = text.charCodeAt(end + 1);
    const pair = code >= 0xd800 && code <= 0xdbff && low >= 0xdc00 && low <= 0xdfff;
    let bytes: number;
    if (pair) bytes = 4;
    else if (code >= 0xd800 && code <= 0xdfff) bytes = 6;
    else if (code < 32) bytes = escapedControls.includes(code) ? 2 : 6;
    else if (code === 34 || code === 92) bytes = 2;
    else bytes = code < 0x80 ? 1 : code < 0x800 ? 2 : 3;
    if (bytes > budget) break;
    budget -= bytes;
    end += pair ? 2 : 1;
  }
  return end;
}

function validateDetailQuery(query: BoardDetailQuery) {
  if (query.detailPath === undefined && (query.detailOffset !== undefined || query.detailVersion)) {
    throw new Error(prompt('events/board-detail-path-required'));
  }
  if (query.detailOffset && !query.detailVersion) throw new Error(prompt('events/board-detail-version-required'));
}

function pageDetail(value: unknown, contents: string, detailPath: (string | number)[], detailOffset: number,
  version: string, budget: number, selectors?: Selectors, sampledAt?: number) {
  const prefix = `{"version":"${version}","value":`;
  const suffix = ',"next":null}';
  if (detailOffset === 0 && contents.length <= budget && prefix.length + Buffer.byteLength(contents) + suffix.length <= budget) {
    return wire({ version, value: value === undefined ? JSON.parse(contents) : value, next: null }, `${prefix}${contents}${suffix}`, sampledAt);
  }
  if (detailOffset >= contents.length) throw new Error('Board detail offset is outside this value.');
  const code = contents.charCodeAt(detailOffset);
  const before = contents.charCodeAt(detailOffset - 1);
  if (code >= 0xdc00 && code <= 0xdfff && before >= 0xd800 && before <= 0xdbff) {
    throw new Error('Board detail offset splits a UTF-16 surrogate pair.');
  }
  // Reserve the JSON envelope, including the path and the largest possible UTF-16 offset.
  const next = { ...selectors, detailPath, detailOffset: Math.min(contents.length, detailOffset + budget), detailVersion: version };
  const result = { version, format: 'json', offset: detailOffset, chunk: '', next: null as typeof next | null };
  if (contents.length - detailOffset <= budget) {
    result.chunk = contents.slice(detailOffset);
    const final = JSON.stringify(result);
    if (Buffer.byteLength(final) <= budget) return wire(result, final, sampledAt);
    result.chunk = '';
  }
  result.next = next;
  const end = chunkEnd(contents, detailOffset, budget - Buffer.byteLength(JSON.stringify(result)));
  if (end === detailOffset) throw new Error('Board detail selectors exceed the tool response budget.');
  result.chunk = contents.slice(detailOffset, end);
  if (end < contents.length) next.detailOffset = end;
  else result.next = null;
  return wire(result, JSON.stringify(result), sampledAt);
}

export function boardReportResponse(reportDetail: BoardReportDetail, query: BoardDetailQuery, read: () => string) {
  validateDetailQuery(query);
  const { detailPath, detailOffset = 0, detailVersion } = query;
  const { detailPath: path, detailOffset: _offset, detailVersion: version, ...selectors } = reportDetail;
  if (detailPath === undefined) {
    const result = { reportDetail };
    return wire(result, JSON.stringify(result));
  }
  if (detailVersion && detailVersion !== version) {
    const error = { state: 'stale', code: 'BOARD_DETAIL_CHANGED', message: prompt('events/board-detail-changed'),
      restart: { ...selectors, detailPath: path, detailOffset: 0 } };
    return { ...wire(error, JSON.stringify(error)), isError: true };
  }
  // The caller reauthorizes the selected attempt before handing us its immutable body reference.
  return pageDetail(undefined, read(), path, detailOffset, version, textBudget, selectors);
}

export function boardResponse(projection: Record<string, unknown>, query: BoardDetailQuery, selectors?: Selectors, sampledAt?: number) {
  validateDetailQuery(query);
  const text = JSON.stringify(projection);
  const budget = sampledAt === undefined ? textBudget : textBudget - Buffer.byteLength(`"sampledAt":${sampledAt},`);
  const { detailPath, detailOffset = 0, detailVersion } = query;
  if (detailPath === undefined && Buffer.byteLength(text) <= budget) return wire(projection, text, sampledAt);
  const version = versionFor(text, selectors);
  if (detailPath !== undefined) {
    if (detailVersion && detailVersion !== version) throw new Error(prompt('events/board-detail-changed'));
    const value = detailAt(projection, detailPath);
    return pageDetail(value, detailPath.length ? JSON.stringify(value) : text, detailPath, detailOffset, version, budget, selectors, sampledAt);
  }

  const summary: Record<string, unknown> = { continuation: {
    reason: prompt('events/board-detail-instructions'),
    fields: Object.keys(projection).filter(key => projection[key] !== undefined),
    next: { ...selectors, detailPath: [], detailOffset: 0, detailVersion: version },
  } };
  let remaining = budget - Buffer.byteLength(JSON.stringify(summary));
  const add = (key: string, value: unknown) => {
    if (value === undefined) return false;
    const bytes = Buffer.byteLength(JSON.stringify(key)) + Buffer.byteLength(JSON.stringify(value)) + 2;
    if (bytes > remaining) return false;
    remaining -= bytes;
    summary[key] = value;
    return true;
  };
  if (selectors?.action === 'diagnostics') {
    for (const key of ['state', 'scope', 'stage', 'runEpoch', 'mountGeneration', 'lastProgressAt', 'owner', 'nextStep', 'evidence', 'reportIssue',
      'liveJobEvidence']) {
      add(key, projection[key]);
    }
    const blocker = projection.blocker;
    if (blocker && typeof blocker === 'object') {
      const reason = Reflect.get(blocker, 'reason');
      add('blocker', { category: Reflect.get(blocker, 'category'),
        reason: typeof reason === 'string' ? reason.slice(0, 240).toWellFormed() : reason });
    }
    add('groups', outlineRows(projection.groups, ['groupId', 'stage', 'mountGeneration', 'lastProgressAt', 'checkpointId']));
    add('jobs', outlineRows(projection.jobs, ['id', 'groupId', 'stage', 'phase', 'lastProgressAt', 'waitMs']));
  }
  if (selectors?.action === 'recovery') {
    for (const key of ['state', 'runEpoch', 'nextStep']) add(key, projection[key]);
    for (const key of ['owner', 'providerOwner', 'recoveryOwner']) add(key, outlineRow(projection[key], ['state', 'retained']));
    add('cleanup', outlineRow(projection.cleanup, ['stage', 'updatedAt']));
    for (const key of ['blockers', 'restorationBlockers']) {
      const blockers = projection[key];
      if (Array.isArray(blockers)) add(key, blockers.slice(0, 3).map(reason => typeof reason === 'string' ? reason.slice(0, 240) : reason));
    }
    const branches = outlineRows(projection.branches, ['groupId', 'phase', 'runEpoch', 'generation', 'checkpointId']);
    if (branches && Array.isArray(projection.branches)) {
      for (let i = 0; i < branches.length; i++) {
        const row = branches[i];
        const resources: unknown = projection.branches[i]?.resources;
        if (row && resources && typeof resources === 'object') {
          const waiters = Reflect.get(resources, 'restoreWaiters');
          if (waiters === null || typeof waiters === 'number') row.resources = { restoreWaiters: waiters };
        }
      }
    }
    add('branches', branches);
  }
  const activity = projection.jobActivity;
  if (activity && typeof activity === 'object') {
    const counts = outlineRow(Reflect.get(activity, 'counts'), ['preparing', 'admitted', 'cancelPending', 'cleaning']);
    const items: unknown = Reflect.get(activity, 'items');
    const blockers: unknown = Reflect.get(activity, 'blockers');
    if (Array.isArray(items) && Array.isArray(blockers)) {
      const limit = 8;
      const rows: Record<string, unknown>[] = [];
      for (const current of [true, false]) {
        for (let i = items.length - 1; i >= 0 && rows.length < limit; i--) {
          const job = items[i];
          if (Boolean(job && !job.needsVerification && job.phase !== 'settled') !== current) continue;
          const row = outlineJob(job);
          if (row) rows.push(row);
        }
      }
      for (const size of [limit, 2, 0]) {
        const shown = rows.slice(0, size);
        const warnings = blockers.slice(Math.max(0, blockers.length - size)).map(outlineJob);
        if (add('jobActivity', { counts, items: shown, itemsOmitted: items.length - shown.length,
          blockers: warnings, blockersOmitted: blockers.length - warnings.length })) break;
      }
    }
  }
  for (const key of ['teamId', 'teamName', 'workspace', 'paused', 'closed', 'goalRevision', 'controlMode', 'archiveId', 'format', 'total',
    'nextCursor', 'state', 'id', 'opKey', 'revision', 'reason', 'starting', 'owned', 'liveJobEvidence']) add(key, projection[key]);
  for (const key of ['goal', 'projectGoal', 'teamTask']) add(key, previewText(projection[key], 500));
  if (Array.isArray(projection.teams)) {
    const teams = projection.teams.slice(0, previewRows).map(team => selectors?.action === 'directory' ? {
      ...outlineRow(team, ['teamId', 'teamName', 'status']), goal: previewText(team.goal, 240),
      coordinator: outlineRow(team.coordinator, ['member', 'status', 'address']),
      experts: outlineRows(team.experts, ['member', 'role', 'status', 'address']),
    } : {
      ...outlineRow(team, ['teamId', 'teamName', 'coordinator', 'runEpoch', 'controlMode', 'closed', 'owned', 'recovery', 'updatedAt', 'totalExecutions']),
      goal: previewText(team.goal, 240),
      coordinatorLaunch: team.coordinatorLaunch && { phase: team.coordinatorLaunch.phase,
        failure: typeof team.coordinatorLaunch.failure === 'string' ? team.coordinatorLaunch.failure.slice(0, 240).toWellFormed() : undefined },
      progress: outlineRow(team.progress, ['reportId', 'at']),
      executions: outlineRows(team.executions, ['executionId', 'name', 'groupId', 'status']),
      branchConflicts: outlineRows(team.branchConflicts, ['groupId', 'scope', 'kind', 'path']),
      delivery: outlineRow(team.delivery, ['id', 'state', 'written', 'accepted', 'remaining', 'conflicts']),
      reportedGit: outlineRow(team.reportedGit, ['state', 'commit', 'reportId', 'source']),
    });
    if (!add('teams', teams)) {
      for (const count of [20, 5]) if (teams.length > count && add('teams', teams.slice(0, count))) break;
      if (!summary.teams) add('teams', teams.slice(0, 5).map(team => ({
        ...outlineRow(team, ['teamId', 'teamName', 'status', 'controlMode', 'closed', 'owned', 'recovery']), goal: team.goal,
      })));
    }
  }
  add('delivery', outlineRow(projection.delivery, ['id', 'opKey', 'state', 'written', 'accepted', 'remaining', 'conflicts']));
  add('deliveryPending', outlineRow(projection.deliveryPending, ['id', 'runEpoch', 'state']));
  add('branchConflicts', outlineRows(projection.branchConflicts, ['groupId', 'scope', 'path', 'kind']));
  if (projection.supervision && typeof projection.supervision === 'object') {
    const current = outlineRow(Reflect.get(projection.supervision, 'current'), ['id', 'reason']);
    if (current) add('supervision', { current });
  }
  add('reportedGit', outlineRow(projection.reportedGit, ['state', 'commit', 'reportId', 'at', 'coordinator', 'goalRevision', 'source']));
  add('requiredChecks', outlineRows(projection.requiredChecks, ['name', 'scope', 'status', 'definitionDigest']));
  add('goalPlan', outlineRow(projection.goalPlan, ['revision', 'text']));
  add('goalSource', outlineRow(projection.goalSource, ['kind', 'feedbackId']));
  // A role preview must not turn a declared tool set into apparent OMP defaults.
  if (Array.isArray(projection.roles)) add('roles', projection.roles.slice(0, previewRows));
  add('completion', outlineRow(projection.completion, ['revision', 'completedAt']));
  add('feedback', outlineRows(projection.feedback, ['feedbackId', 'intent', 'disposition', 'executed', 'replied']));
  add('groups', outlineRows(projection.groups, ['groupId', 'name', 'kind', 'state', 'head', 'syncedRev', 'workRev', 'planRev',
    'checkpointId', 'pushedHead', 'pendingMerge']));
  if (projection.members && typeof projection.members === 'object') {
    add('members', {
      main: outlineRow(Reflect.get(projection.members, 'main'), ['member', 'address']),
      coordinator: outlineRow(Reflect.get(projection.members, 'coordinator'), ['member', 'address']),
      experts: outlineRows(Reflect.get(projection.members, 'experts'), ['member', 'address', 'executionId', 'attemptId', 'groupId']),
    });
  }
  if (Array.isArray(projection.executions)) {
    const rows = projection.executions as { active?: unknown; history?: Record<string, unknown>[] }[];
    const preview = rows.slice(0, previewRows).map(execution => {
      const row = outlineRow(execution, ['executionId', 'name', 'groupId', 'status']);
      const active = outlineAttempt(execution.active);
      const history: Record<string, unknown>[] = [];
      if (execution.history) for (let i = execution.history.length - 1; i >= 0 && history.length < 3; i--) {
        const attempt = execution.history[i]!;
        if (i === execution.history.length - 1 || attempt.reportDetail) {
          const outline = outlineAttempt(attempt);
          if (outline) history.push(outline);
        }
      }
      return { ...row, active, ...(history.length && { history: history.reverse() }) };
    });
    for (const count of [preview.length, 10, 3, 1]) if (add('executions', preview.slice(0, count))) break;
  }
  if (Array.isArray(projection.handoffs)) {
    const preview = projection.handoffs.slice(0, previewRows).map(row => ({
      ...outlineRow(row, ['batchId', 'executionId', 'attemptId', 'groupId', 'outcome', 'goalRevision', 'issuerSuperseded', 'sharedRev', 'realRev']),
      reportDetail: row.reportDetail,
    }));
    for (const count of [preview.length, 10, 3, 1]) if (add('handoffs', preview.slice(0, count))) break;
  }
  add('tickets', outlineRows(projection.tickets, ['id', 'name', 'groupId', 'title', 'assignee', 'recordStatus', 'recordRev', 'recordBy', 'migrationWarning']));
  const planFields = ['ownerKey', 'member', 'phase', 'group', 'planningGroupId',
    'executionId', 'ticket', 'revision', 'runEpoch', 'attemptId', 'historical'];
  add('plan', outlineRow(projection.plan, planFields));
  if (Array.isArray(projection.plans)) {
    const plans = projection.plans.slice(0, previewRows).map(plan => outlineRow(plan, planFields));
    for (const count of [plans.length, 10, 3, 1]) if (add('plans', plans.slice(0, count))) break;
  }
  add('ompTasks', outlineRows(projection.ompTasks, ['executionId', 'attemptId', 'member', 'status', 'stale', 'currentTool', 'toolCount']));
  add('items', outlineRows(projection.items, ['seq', 'eventId', 'kind', 'batchId', 'targetRev']));
  add('commitments', outlineRows(projection.commitments, ['groupId', 'promiseId', 'output']));
  return wire(summary, JSON.stringify(summary), sampledAt);
}
