import type { Board } from '../src/planning/model.ts';
import type { ProgressReport, Statement, SupervisionState } from '../src/supervision/reports.ts';

export function archivedReport(board: Board, reason: ProgressReport['reason'], statement: Statement, at = Date.now()) {
  const ws = board.workspace!;
  const archive: SupervisionState = board.supervision ??= { history: [] };
  if (archive.current) archive.history.push(archive.current);
  const report: ProgressReport = { ...statement, id: archive.history.length + 1, reason, at, epoch: ws.runEpoch,
    coordinator: ws.coordinatorMember!, revision: ws.goalRev, goalRevision: board.goalPlan?.revision, mainRev: ws.head };
  archive.current = report;
  return report;
}
