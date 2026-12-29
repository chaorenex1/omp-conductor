import type { Database } from 'bun:sqlite';
import { digest } from '../baseline/baseline-git.ts';
import type { Board, Execution, RecordEntry, Report } from '../planning/model.ts';
import { cacheStorageRead, storageReadScope } from './storage-read-cache.ts';

const inlineReportBytes = 16 * 1024;
const aggregateInlineBytes = 96 * 1024;
const aggregatePreviewBytes = 32 * 1024;
const sha256 = /^[a-f0-9]{64}$/;
export const executionReportStampTable = 'workspace_execution_report_stamp';

declare module './workspace-store.ts' {
  interface WorkspaceState {
    executionReportBudget?: { inlineBytes: number; previewBytes: number };
  }
}

export function ensureExecutionReports(db: Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS workspace_execution_reports (
    goal_id TEXT NOT NULL, history_batch TEXT NOT NULL, execution_id TEXT NOT NULL, attempt_id TEXT NOT NULL,
    handoff_batch TEXT NOT NULL, digest TEXT NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY(goal_id,history_batch,execution_id,attempt_id,handoff_batch,digest)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS ${executionReportStampTable} (
    id INTEGER PRIMARY KEY CHECK(id=1), token TEXT NOT NULL CHECK(length(token)=32)
  );
  INSERT OR IGNORE INTO ${executionReportStampTable} VALUES (1,hex(randomblob(16)));
  CREATE TRIGGER IF NOT EXISTS workspace_report_stamp_insert AFTER INSERT ON workspace_execution_reports
    BEGIN UPDATE ${executionReportStampTable} SET token=hex(randomblob(16)) WHERE id=1; END;
  CREATE TRIGGER IF NOT EXISTS workspace_report_stamp_update AFTER UPDATE ON workspace_execution_reports
    BEGIN UPDATE ${executionReportStampTable} SET token=hex(randomblob(16)) WHERE id=1; END;
  CREATE TRIGGER IF NOT EXISTS workspace_report_stamp_delete AFTER DELETE ON workspace_execution_reports
    BEGIN UPDATE ${executionReportStampTable} SET token=hex(randomblob(16)) WHERE id=1; END;`);
}

type ReportKey = [string, string, string, string, string, string];

function reportKey(board: Board, executionId: string, attempt: RecordEntry, hash: string): ReportKey {
  const workspace = board.workspace;
  const batch = workspace?.inputHistory?.batch;
  if (!workspace || !batch || !attempt.attemptId || !executionId || attempt.id !== executionId || !sha256.test(hash)) {
    throw new Error(`Invalid stored report reference for goal ${workspace?.goalId ?? '(unbound)'}, execution ${executionId}.`);
  }
  return [workspace.goalId, batch, executionId, attempt.attemptId, attempt.batchId ?? '', hash];
}

function loadReport(db: Database, key: ReportKey, outcome: Report['outcome']) {
  const row = db.query<{ payload: string }, typeof key>(`SELECT payload FROM workspace_execution_reports
    WHERE goal_id=? AND history_batch=? AND execution_id=? AND attempt_id=? AND handoff_batch=? AND digest=?`).get(...key);
  if (!row || digest(row.payload) !== key[5]) {
    throw new Error(`Missing or corrupt stored report for goal ${key[0]}, execution ${key[2]}, attempt ${key[3]}.`);
  }
  const exact = JSON.parse(row.payload) as Report;
  if (exact.outcome !== outcome || exact.detail || typeof exact.summary !== 'string' || !Array.isArray(exact.evidence) ||
      exact.evidence.some(item => typeof item !== 'string')) {
    throw new Error(`Invalid stored report for goal ${key[0]}, execution ${key[2]}, attempt ${key[3]}.`);
  }
  return { exact, payload: row.payload };
}

/** The caller must authorize and select the attempt in the same control read snapshot. */
export function readExecutionReport(db: Database, board: Board, executionId: string, attempt: RecordEntry): Report | undefined {
  const report = attempt.report;
  return report?.detail ? loadReport(db, reportKey(board, executionId, attempt, report.detail.digest), report.outcome).exact : report;
}

/** Paginated reads cache only the detached serialized body, after the caller authorizes its attempt. */
export function readExecutionReportText(db: Database, board: Board, executionId: string, attempt: RecordEntry): string | undefined {
  const report = attempt.report;
  if (!report?.detail) return report && JSON.stringify(report);
  const key = reportKey(board, executionId, attempt, report.detail.digest);
  const scope = storageReadScope(db);
  if (!scope || !db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(executionReportStampTable)) {
    return loadReport(db, key, report.outcome).payload;
  }
  const stamp = db.query<{ token: string }, []>(`SELECT token FROM ${executionReportStampTable}
    WHERE id=1 AND 3=(SELECT count(*) FROM sqlite_schema WHERE type='trigger' AND tbl_name='workspace_execution_reports'
      AND name IN ('workspace_report_stamp_insert','workspace_report_stamp_update','workspace_report_stamp_delete'))`).get();
  if (!stamp) return loadReport(db, key, report.outcome).payload;
  // Authorization and the detached digest came from this same snapshot.
  // Only report-body transactions invalidate already verified serialized bytes.
  return cacheStorageRead({ owner: scope.owner, generation: `${scope.stamp.schema}:${stamp.token}` }, 'execution-report',
    [...key, report.outcome], () => loadReport(db, key, report.outcome).payload, payload => ({ kind: 'reports', weight: payload.length * 2 + 32 }));
}

function prefix(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const last = text.charCodeAt(limit - 1);
  return `${text.slice(0, last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit)}…`;
}

function storeReport(db: Database, board: Board, execution: Execution, attempt: RecordEntry, staging: boolean): boolean {
  const report = attempt.report;
  if (!report) return false;
  if (report.detail) throw new Error(`Execution ${execution.id} already contains a detached report.`);
  if ((report.outcome !== 'blocked' && report.outcome !== 'submit') || typeof report.summary !== 'string' ||
      !Array.isArray(report.evidence) || report.evidence.some(item => typeof item !== 'string')) {
    throw new Error(`Invalid report for execution ${execution.id}.`);
  }
  if (report.outcome === 'blocked') {
    if (attempt.reason === report.summary) delete attempt.reason;
    if (execution.history.at(-1) === attempt && execution.reason === report.summary) delete execution.reason;
  }
  const payload = JSON.stringify(report);
  const bytes = Buffer.byteLength(payload);
  // These counters move atomically with attempt history. Ordinary control
  // writes never scan or load cold reports just to enforce the text budget.
  const budget = board.workspace!.executionReportBudget ??= { inlineBytes: 0, previewBytes: 0 };
  if (bytes <= inlineReportBytes && budget.inlineBytes + bytes <= aggregateInlineBytes) {
    budget.inlineBytes += bytes;
    return false;
  }
  const hash = digest(payload);
  const key = reportKey(board, execution.id, attempt, hash);
  db.run('INSERT INTO workspace_execution_reports VALUES (?,?,?,?,?,?,?)', [...key, payload]);
  const summary = prefix(report.summary, 512), evidence = report.evidence.slice(0, 2).map(item => prefix(item, 160));
  const previewBytes = Buffer.byteLength(JSON.stringify([summary, evidence]));
  const previewFits = budget.previewBytes + previewBytes <= aggregatePreviewBytes;
  if (previewFits) budget.previewBytes += previewBytes;
  attempt.report = { outcome: report.outcome, summary: previewFits ? summary : '',
    evidence: previewFits ? evidence : [], detail: { digest: hash } };
  if (staging && JSON.stringify(readExecutionReport(db, board, execution.id, attempt)) !== payload) {
    throw new Error(`Prepared report did not preserve the original bytes for execution ${execution.id}, attempt ${key[3]}.`);
  }
  return true;
}

/** The caller commits the report body and attempt transition together. */
export function persistExecutionReport(db: Database, board: Board, execution: Execution, attempt: RecordEntry): void {
  if (!db.inTransaction) throw new Error('Report writes require a control transaction.');
  storeReport(db, board, execution, attempt, false);
}

/** Individual inserts stage bodies without modifying the authoritative goal. */
export function stageExecutionReports(db: Database, board: Board): number {
  if (db.inTransaction) throw new Error('Report preparation must be outside the control write transaction.');
  delete board.workspace!.executionReportBudget;
  let count = 0;
  for (const execution of board.executions ?? []) for (const attempt of execution.history) {
    if (storeReport(db, board, execution, attempt, true)) count++;
  }
  return count;
}

/** Called only for an abandoned, never-published input batch. */
export function discardPreparedExecutionReports(db: Database, goalId: string, batch: string): void {
  if (!db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workspace_execution_reports'").get()) return;
  const remove = db.query(`DELETE FROM workspace_execution_reports WHERE
    (goal_id,history_batch,execution_id,attempt_id,handoff_batch,digest) = (
      SELECT goal_id,history_batch,execution_id,attempt_id,handoff_batch,digest FROM workspace_execution_reports
      WHERE goal_id=? AND history_batch=? LIMIT 1)`);
  while (remove.run(goalId, batch).changes) { /* One body per transaction. */ }
}
