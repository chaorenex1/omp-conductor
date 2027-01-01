import guidance from '../../prompts/guidance.json';
import { Database } from 'bun:sqlite';
import { mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { checkPath, directoryIdentity, fold, git, isControl, records, stat } from '../baseline/baseline-git.ts';
import { visitGitBlobs } from '../baseline/baseline-files.ts';
import { exportNative } from './legacy-export.ts';
import { clean } from '../ui/text.ts';
import { controlLocation, currentGoalFormat, firstFullWorkspaceFormat, firstWorkspaceFormat, goalFormatColumn, isWorkspaceFormat, readControlBoard,
  type ControlGoal } from '../storage/control-db.ts';
import type { ReportedGit } from '../supervision/reports.ts';

type HistoricalDelivery = { key: string; input?: { action: 'finish'; message?: string; commit?: boolean }; pushed?: false } &
  ({ state: 'pending'; freezeId?: string; journal?: { stage: string; commit?: string } } |
    { state: 'not_committed'; locations?: unknown; verification?: unknown } |
    { state: 'committed' | 'no_change'; freezeId: string; commit: string; parent: string; tree: string; targetRef: string;
      startingCommit?: string; repository?: string; locations?: unknown });

declare module '../planning/model.ts' {
  interface Board {
    /** Only older snapshots and migration preimages contain these records. */
    delivery?: HistoricalDelivery;
    freeze?: { id: string; state: string; commit?: boolean; binding?: { tree: string; parent: string } };
  }
}

const firstNativeDeliveryFormat = 6;
type ArchivedGoal = { id: number; format: number; goal: string; commitId: string | null; reportedGit?: ReportedGit };

/** Historical boards are decoded only for inspection, never opened as the current protocol. */
export function archivedGoals(cwd: string, before = Number.MAX_SAFE_INTEGER): ArchivedGoal[] {
  const { file } = controlLocation(cwd);
  if (!stat(file)) return [];
  using db = new Database(file, { readonly: true, strict: true });
  const rows = db.query<Omit<ArchivedGoal, 'reportedGit'> & { reportJson: string | null }, [number]>(`SELECT id, format,
    substr(json_extract(snapshot, '$.board.goal'),1,160) AS goal,
    CASE WHEN format = 1 THEN json_extract(snapshot, '$.board.native.published')
         WHEN format < ${firstNativeDeliveryFormat} THEN json_extract(snapshot, '$.board.delivery.commit') END AS commitId,
    CASE WHEN format >= ${firstNativeDeliveryFormat} THEN
      CASE WHEN json_type(snapshot, '$.board.supervision.current.git') = 'object'
        THEN json_extract(snapshot, '$.board.supervision.current.git')
        ELSE (SELECT json_extract(report.value, '$.git') FROM json_each(snapshot, '$.board.supervision.history') AS report
          WHERE report.type = 'object' AND json_type(report.value, '$.git') = 'object' ORDER BY report.key DESC LIMIT 1)
      END
    END AS reportJson
    FROM (SELECT id,${goalFormatColumn(db)} AS format,snapshot FROM goals)
    WHERE id < ? AND (format = 1 OR format BETWEEN ${firstWorkspaceFormat} AND ${currentGoalFormat})
      AND json_extract(snapshot, '$.board.closed') = 1 ORDER BY id DESC LIMIT 20`).all(before);
  return rows.map<ArchivedGoal>(({ reportJson, ...row }) => {
    if (!reportJson) return row;
    const { state, commit } = JSON.parse(reportJson) as { state?: unknown; commit?: unknown };
    if (state === 'committed' && typeof commit === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) {
      return { ...row, reportedGit: { state, commit } };
    }
    if (state === 'no_change' || state === 'not_committed' || state === 'blocked') return { ...row, reportedGit: { state } };
    return row;
  });
}

type HistoricCommitment = {
  groupId: string; promiseId: string; output: string; consumerGroupIds: string[]; contactDuty: string; neededAt: string; acceptance: string;
};

type HistoricWorkflow = {
  groupChecks?: { candidates?: unknown[] }; groupAgreements?: { consumption?: unknown[] };
  groups?: { groupId: string; promises?: Omit<HistoricCommitment, 'groupId'>[] }[];
  freeze?: { review?: object; requiredReview?: object };
};

function hasTable(db: Database, name: string) {
  return !!db.query('SELECT 1 FROM sqlite_schema WHERE type=? AND name=?').get('table', name);
}

function workflowArchive(db: Database, id: number) {
  const cutover = hasTable(db, 'workspace_legacy_cutover') && db.query<ControlGoal, [number, number]>(`
    SELECT goal_row_id AS id, format, snapshot FROM workspace_legacy_cutover
    WHERE goal_row_id=? AND format=?`).get(id, firstFullWorkspaceFormat);
  const migration = hasTable(db, 'workspace_goal_migrations') && db.query<ControlGoal, [number, number, number]>(`
    SELECT goal_row_id AS id, format, snapshot FROM workspace_goal_migrations
    WHERE goal_row_id=? AND format BETWEEN ? AND ?`).get(id, firstWorkspaceFormat, firstFullWorkspaceFormat - 1);
  const column = goalFormatColumn(db);
  const row = cutover || migration || db.query<ControlGoal, [number, number, number]>(`
    SELECT id, ${column} AS format, snapshot FROM goals WHERE id=? AND ${column} BETWEEN ? AND ?
      AND json_extract(snapshot, '$.board.closed')=1`).get(id, firstWorkspaceFormat, firstNativeDeliveryFormat - 1);
  if (!row) return;
  const archived = readControlBoard(row);
  const board = archived.workspaceRemoved?.historical ?? archived;
  const goalId = board.workspace?.goalId;
  if (typeof goalId !== 'string' || !goalId) throw new Error('Invalid legacy goal archive identity.');
  const current = db.query<{ goalId: string }, [number]>(
    `SELECT coalesce(json_extract(snapshot, '$.board.workspace.goalId'),
      json_extract(snapshot, '$.board.workspaceRemoved.goalId')) AS goalId FROM goals WHERE id=?`).get(id);
  if (current?.goalId !== goalId) throw new Error('Invalid legacy goal archive identity.');
  // Earlier preimages retain commitments removed before format 5; the cutover
  // preimage carries the last original goal, constraints, and delivery selection.
  const newer = migration && hasTable(db, 'workspace_legacy_workflow') &&
    db.query<ControlGoal, [number]>('SELECT goal_row_id AS id, format, snapshot FROM workspace_legacy_workflow WHERE goal_row_id=?').get(id);
  const commitmentRow = newer || migration || row;
  const workflow = commitmentRow === row ? board : readControlBoard(commitmentRow);
  if ((newer && newer.format !== 4) || workflow.workspace?.goalId !== goalId) throw new Error('Invalid legacy workflow archive identity.');
  return { row, board, goalId, format: commitmentRow.format, workflow: workflow as HistoricWorkflow };
}

function commitmentPage(workflow: HistoricWorkflow | undefined, cursor: number, limit: number) {
  const commitments: HistoricCommitment[] = [];
  let total = 0;
  for (const { groupId, promises } of workflow?.groups ?? []) {
    if (!promises?.length) continue;
    const end = Math.min(promises.length, cursor + limit - total);
    for (let i = Math.max(0, cursor - total); i < end; i++) {
      const { promiseId, output, consumerGroupIds, contactDuty, neededAt, acceptance } = promises[i]!;
      if ([groupId, promiseId, output, contactDuty, neededAt, acceptance].some(field => typeof field !== 'string') ||
          !Array.isArray(consumerGroupIds) || consumerGroupIds.some(group => typeof group !== 'string')) {
        throw new Error('Invalid historical commitment record.');
      }
      commitments.push({ groupId, promiseId, output, consumerGroupIds, contactDuty, neededAt, acceptance });
    }
    total += promises.length;
  }
  const next = cursor + commitments.length;
  return { commitments, total, nextCursor: next < total ? next : null };
}

/** Reads only the authenticated goal's original archive, never an active commitment ledger. */
export function historicalCommitments(db: Database, goalId: string, cursor = 0, limit = 12) {
  const goal = db.query<{ id: number }, [string]>(`
    SELECT id FROM goals WHERE json_extract(snapshot, '$.board.workspace.goalId')=?`).get(goalId);
  const archive = goal && workflowArchive(db, goal.id);
  if (archive && archive.goalId !== goalId) throw new Error('Invalid legacy workflow archive identity.');
  return { archiveId: archive ? archive.row.id : null, format: archive ? archive.format : null,
    ...commitmentPage(archive?.workflow, cursor, limit) };
}

/** Bounded inspection of the original format, never a live board or a raw receipt dump. */
export function legacyGoalHistory(cwd: string, id?: number, cursor = 0, offset = 0): string[] {
  const { file } = controlLocation(cwd);
  if (!stat(file)) return [];
  using db = new Database(file, { readonly: true, strict: true });
  if (id === undefined) {
    const sources: string[] = [];
    if (hasTable(db, 'workspace_goal_migrations')) sources.push(`SELECT goal_row_id AS id, format
      FROM workspace_goal_migrations WHERE format BETWEEN ${firstWorkspaceFormat} AND ${firstFullWorkspaceFormat - 1}`);
    if (hasTable(db, 'workspace_legacy_cutover')) sources.push(`SELECT goal_row_id AS id, format
      FROM workspace_legacy_cutover WHERE format=${firstFullWorkspaceFormat}`);
    return sources.length ? db.query<{ id: number; format: number }, []>(`
      SELECT id, max(format) AS format FROM (${sources.join(' UNION ALL ')}) GROUP BY id ORDER BY id DESC LIMIT 20`).all()
      .map(row => `#${row.id} · format ${row.format} · read-only migration archive`) : [];
  }
  const archive = workflowArchive(db, id);
  if (!archive) return [];
  const { row, board, goalId, workflow } = archive;
  const control = board.control as (NonNullable<typeof board.control> & {
    failures?: unknown[]; diagnoses?: unknown[]; escalations?: unknown[];
  }) | undefined;
  const reports = board.supervision;
  const history = reports?.history ?? [];
  const current = reports?.current;
  const archived = hasTable(db, 'workspace_legacy_receipts') ? db.query<{ count: number }, [string]>(
    'SELECT count(*) AS count FROM workspace_legacy_receipts WHERE goal_id=?').get(goalId)!.count : 0;
  const lines = [
    `#${row.id} · format ${row.format} · read-only migration archive`,
    `Reports: ${history.length + Number(!!current)} · original user feedback records: ${control?.feedback.length ?? 0}`,
    `Retired records · quality failures: ${control?.failures?.length ?? 0} · diagnoses: ${control?.diagnoses?.length ?? 0} · escalations: ${control?.escalations?.length ?? 0} · receipts: ${archived}`,
  ];
  const page = commitmentPage(workflow, cursor, 12);
  lines.push(`Retired reviews: ${(workflow.groupChecks?.candidates?.length ?? 0) + Number(!!(workflow.freeze?.review ?? workflow.freeze?.requiredReview))}` +
    ` · historical commitments: ${page.total} · consumption records: ${workflow.groupAgreements?.consumption?.length ?? 0}`);
  if ((cursor || offset) && !page.commitments.length) throw new Error('No historical commitment at that cursor.');
  let remaining = 2400;
  let next = page.nextCursor === null ? undefined : String(page.nextCursor);
  for (const [index, promise] of page.commitments.entries()) {
    const fields = [promise.groupId, promise.promiseId, promise.output, promise.consumerGroupIds.join(', '),
      promise.contactDuty, promise.neededAt, promise.acceptance];
    const line = fields.map(clean).join(' · ');
    const start = index === 0 ? offset : 0;
    if (start > line.length) throw new Error('Historical commitment text offset is outside the record.');
    let end = Math.min(line.length, start + remaining);
    if (end < line.length && end > start && /[\uD800-\uDBFF]/u.test(line.charAt(end - 1))) end--;
    if (end > start) lines.push(line.slice(start, end));
    remaining = Math.max(0, remaining - (end - start) - 1);
    if (end < line.length) {
      next = `${cursor + index}${end ? ` ${end}` : ''}`;
      break;
    }
  }
  if (next !== undefined) lines.push(`More commitments: /team-history legacy ${id} ${next}`);
  if (cursor || offset) return lines;
  if (row.format === firstFullWorkspaceFormat) {
    const selected = board.delivery?.input?.commit ?? board.freeze?.commit;
    if (typeof selected === 'boolean') lines.push(`Historical Git selection (not a user restriction): ${selected ? 'commit' : 'do not commit'}`);
    for (const [label, entries] of [['Saved goal constraint', board.goalPlan?.constraints], ['Saved goal exclusion', board.goalPlan?.exclusions]] as const) {
      if (!entries?.length) continue;
      for (const value of entries.slice(0, 4)) lines.push(`${label}: ${clean(value).slice(0, 240)}`);
      if (entries.length > 4) lines.push(`${label}s omitted: ${entries.length - 4}`);
    }
  }
  if (reports?.final && Number.isSafeInteger(reports.final.epoch)) lines.push(`Final record · epoch ${reports.final.epoch}`);
  const reportRows = history.slice(-11);
  if (current) reportRows.push(current);
  for (const report of reportRows) {
    if (!Number.isSafeInteger(report.id) || report.id < 1) continue;
    const old = report as { reason: string; status?: string; feedback?: { decision?: string } | { decision?: string }[] };
    const status = old.status;
    const decision = Array.isArray(old.feedback) ? old.feedback.at(-1)?.decision : old.feedback?.decision;
    lines.push(`Report #${report.id}${old.reason === 'resolution' ? ' · former correction report' : ''}${status === 'pending' ? ' · unread' : ''}${
      decision === 'confirm' ? ' · acknowledged by Main' : decision === 'adjust' ? ' · advice from Main' : ''}`);
  }
  return lines;
}

function intersects(a: string, b: string) {
  const rel = relative(a, b);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

export async function exportDelivery(cwd: string, destination: string, archiveId?: number) {
  const { file, root } = controlLocation(cwd);
  const db = new Database(file, { readonly: true, strict: true });
  let row: ControlGoal | null;
  try {
    row = db.query<ControlGoal, [number | null]>(`SELECT id, ${goalFormatColumn(db)} AS format, snapshot FROM goals
      WHERE id = COALESCE(?, (SELECT max(id) FROM goals))`).get(archiveId ?? null);
  } finally { db.close(); }
  if (!row || (row.format !== 1 && !isWorkspaceFormat(row.format))) throw new Error('No supported archive at that ID.');
  const archived = readControlBoard(row);
  const removed = archived.workspaceRemoved;
  const board = removed?.historical ?? archived;
  if (removed?.historical && board.workspace?.goalId !== removed.goalId) throw new Error('Invalid legacy goal archive identity.');
  if (!board.closed) throw new Error('Only a closed delivery can be exported.');
  if (row.format === 1 && board.native?.published && board.native.root === root) return exportNative(board.native, destination);
  const ws = board.workspace, delivery = board.delivery, repo = ws?.repository, binding = board.freeze?.binding;
  if (row.format >= firstNativeDeliveryFormat || !isWorkspaceFormat(row.format) || !ws || !repo ||
      !delivery || delivery.state === 'pending' || delivery.state === 'not_committed' ||
      board.freeze?.state !== 'verified' ||
      board.freeze.id !== delivery.freezeId || binding?.tree !== delivery.tree || binding.parent !== delivery.parent ||
      ws.targetRef !== delivery.targetRef || ws.root !== root || ws.rootIdentity !== directoryIdentity(root) ||
      repo.worktreeIdentity !== directoryIdentity(repo.worktree) || repo.gitIdentity !== directoryIdentity(repo.gitDir) ||
      repo.commonIdentity !== directoryIdentity(repo.commonDir)) throw new Error('No verified delivery for this repository.');
  const dir = realpathSync.native(destination);
  if (!isAbsolute(destination) || fold(dir) !== fold(resolve(destination)) || !stat(dir)?.isDirectory() ||
      [repo.worktree, repo.gitDir, repo.commonDir].some(path => intersects(dir, path) || intersects(path, dir)) || readdirSync(dir).length) {
    throw new Error(guidance.exportDirectory);
  }
  const { commit, tree, parent } = delivery;
  if (![commit, tree, parent].every(oid => /^[a-f0-9]+$/.test(oid) && oid.length === (repo.objectFormat === 'sha1' ? 40 : 64)) ||
      git(repo.worktree, ['rev-parse', `${commit}^{tree}`]).text() !== tree || (delivery.state === 'no_change' ? commit !== parent :
        git(repo.worktree, ['rev-list', '--parents', '-1', commit]).text() !== `${commit} ${parent}`)) {
    throw new Error('The archived Git object, parent or tree could not be verified.');
  }
  // Read raw committed blobs. A checkout would also honor filters, which could rewrite the export.
  const names = new Map<string, string>();
  const files = new Map<string, { path: string; mode: string }[]>();
  let count = 0;
  for (const record of records(git(root, ['ls-tree', '-rz', tree, '--', '.']).check())) {
    const tab = record.indexOf('\t');
    const [mode, type, oid] = record.slice(0, tab).split(' ');
    const path = record.slice(tab + 1);
    checkPath(path);
    if (type !== 'blob' || (mode !== '100644' && mode !== '100755') || isControl(path)) throw new Error(`Unsupported export entry: ${path}`);
    let prefix = '';
    for (const part of path.split('/')) {
      prefix = prefix ? `${prefix}/${part}` : part;
      const key = fold(prefix);
      if (names.has(key) && names.get(key) !== prefix) throw new Error('Case collision in the committed tree.');
      names.set(key, prefix);
    }
    const copies = files.get(oid);
    if (copies) copies.push({ path, mode });
    else files.set(oid, [{ path, mode }]);
    count++;
  }
  const created = new Set([dir]);
  function makeParent(path: string) {
    if (created.has(path)) return;
    makeParent(dirname(path));
    mkdirSync(path);
    created.add(path);
  }
  visitGitBlobs(repo.worktree, [...files.keys()], repo.objectFormat, (oid, bytes) => {
    for (const { path, mode } of files.get(oid)!) {
      const target = join(dir, path);
      makeParent(dirname(target));
      if (fold(realpathSync.native(dirname(target))) !== fold(dirname(target))) throw new Error('Export directory was redirected.');
      writeFileSync(target, bytes, { flag: 'wx', mode: mode === '100755' ? 0o755 : 0o644 });
    }
  });
  return { file_count: count };
}
