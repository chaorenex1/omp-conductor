import type { Board, Execution, RecordEntry } from '../planning/model.ts';
import { executions, teamMemberName } from '../planning/plan.ts';
import { teamByName, teamNameOf } from '../storage/workspace-store.ts';
import { teamOverview, type ConflictScope, type TeamOverview } from '../tools/plan-tools.ts';

export type PanelTarget = { teamId: string; runEpoch: number };
export type PanelTeam = TeamOverview & { historical?: true };
export type PastDispatch = NonNullable<Board['dispatchHistory']>[number] & { missingBrief?: true };

export function panelTarget(board: Board): PanelTarget {
  const ws = board.workspace!;
  return { teamId: ws.goalId, runEpoch: ws.coordinatorLaunch?.runEpoch ?? ws.runEpoch };
}

// Older workspaces may retain an authenticated parent and epoch but no copy of Main's dispatch text.
function panelHistory(board: Board): PastDispatch[] {
  const saved = board.dispatchHistory ?? [];
  const before = saved[0]?.runEpoch ?? panelTarget(board).runEpoch;
  if (before <= 1 || !board.workspace?.teamName) return saved;
  const names = new Map<number, string>();
  function remember(epoch: number | undefined, parent: string) {
    if (epoch && epoch < before && parent) names.set(epoch, teamMemberName(parent));
  }
  for (const execution of executions(board)) {
    for (const attempt of execution.history) {
      const separator = attempt.member.lastIndexOf('.');
      if (separator > 0) remember(attempt.runEpoch, attempt.member.slice(0, separator));
    }
  }
  for (const plan of board.todos ?? []) if (plan.phase === 'coordinator') remember(plan.runEpoch, plan.member);
  for (const report of board.supervision?.history ?? []) remember(report.epoch, report.coordinator);
  if (!names.size) return saved;
  const earlier: PastDispatch[] = [...names].sort(([a], [b]) => a - b).map(([runEpoch, teamName]) =>
    ({ runEpoch, teamName, teamTask: '旧版未记录本轮目标', projectGoal: '', missingBrief: true }));
  return earlier.concat(saved);
}

export function namedPanelTarget(boards: Board[], name: string): PanelTarget | undefined {
  if (boards.some(board => teamNameOf(board) === name)) return panelTarget(teamByName(boards, name));
  const matches = boards.flatMap(board => panelHistory(board).filter(item => item.teamName === name)
    .map(item => ({ teamId: board.workspace!.goalId, runEpoch: item.runEpoch })));
  if (!matches.length) throw new Error('Unknown team name.');
  // An ambiguous historical name opens the picker, never an arbitrary workspace.
  return matches.length === 1 ? matches[0] : undefined;
}

function settledStatus(attempt: RecordEntry) {
  return attempt.state === 'sealed' ? 'done' : attempt.state === 'released' ? 'cancelled' : 'blocked';
}

function currentDelivery(board: Board) {
  const receipt = board.teamDelivery;
  return receipt && !board.dispatchHistory?.some(item => item.snapshot?.delivery?.id === receipt.id) ? receipt : undefined;
}

export function panelTeams(board: Board, mainSid: string, conflicts: ConflictScope[]): PanelTeam[] {
  const current = teamOverview(board, mainSid, conflicts);
  const history = panelHistory(board);
  if (!history?.length) return [current];
  current.runEpoch = panelTarget(board).runEpoch;
  current.delivery = currentDelivery(board);
  const reports = Map.groupBy(board.supervision?.history ?? [], report => report.epoch);
  const gitId = current.reportedGit?.reportId;
  if (gitId !== undefined && board.supervision?.current?.id !== gitId &&
      !reports.get(current.runEpoch)?.some(report => report.id === gitId)) current.reportedGit = undefined;
  const goals = new Map(board.goalHistory?.map(version => [version.goalPlan.revision, version.goalPlan.text]));
  const past: PanelTeam[] = history.toReversed().map(dispatch => {
    const { snapshot, runEpoch } = dispatch;
    const report = reports.get(runEpoch)?.at(-1);
    return { historical: true, teamId: current.teamId, runEpoch, teamName: dispatch.teamName,
      goal: goals.get(dispatch.goalRevision ?? 0) ?? dispatch.teamTask,
      coordinator: snapshot?.coordinator, updatedAt: snapshot?.updatedAt, closed: true, owned: false, controlMode: 'stopped',
      progress: report && { reportId: report.id, at: report.at, summary: report.summary, next: report.next },
      executions: [], totalExecutions: 0, branchConflicts: [], recovery: false, mainRev: snapshot?.head, delivery: snapshot?.delivery };
  });
  const byEpoch = new Map(past.map(team => [team.runEpoch, team]));
  for (const execution of executions(board)) {
    let previous: number | undefined;
    for (let index = execution.history.length - 1; index >= 0; index--) {
      const attempt = execution.history[index]!;
      if (attempt.runEpoch === undefined || attempt.runEpoch === previous) continue;
      previous = attempt.runEpoch;
      const team = byEpoch.get(previous);
      if (!team) continue;
      team.totalExecutions++;
      if (team.executions.length < 12) team.executions.push({ executionId: execution.id, groupId: execution.groupId,
        name: teamMemberName(attempt.member), status: settledStatus(attempt) });
    }
  }
  return [current, ...past];
}

// One interrupted execution may resume in another dispatch. Slice attempts before choosing its latest member or status.
function dispatchExecutions(board: Board, epoch: number) {
  const rows: Execution[] = [];
  for (const execution of executions(board)) {
    const history = execution.history.filter(attempt => attempt.runEpoch === epoch);
    const active = execution.active?.runEpoch === epoch ? execution.active : undefined;
    const last = history.at(-1);
    if (!active && !last) continue;
    if (active === execution.active && history.length === execution.history.length) rows.push(execution);
    else if (!active && last && (execution.active || last !== execution.history.at(-1))) {
      rows.push({ ...execution, active, history, version: last.version, status: settledStatus(last), reason: last.reason });
    } else rows.push({ ...execution, active, history });
  }
  return rows;
}

/** UI projection only. Never use a selected dispatch as a lease, a live directory or a writable board. */
export function dispatchBoard(board: Board, epoch: number) {
  const history = panelHistory(board);
  const current = panelTarget(board).runEpoch === epoch;
  if (!history?.length) return current ? { board, past: undefined } : undefined;
  const index = current ? history.length : history.findIndex(item => item.runEpoch === epoch);
  if (index < 0) return;
  const past = history[index];
  const snapshot = past?.snapshot;
  const prior = history[index - 1];
  const end = past ? past.goalRevision : board.goalPlan?.revision;
  const start = prior?.missingBrief ? (end ?? 0) - 1 : prior?.goalRevision ?? 0;
  const versions = board.goalHistory?.filter(({ goalPlan }) => goalPlan.revision > start && goalPlan.revision <= (end ?? 0));
  const actual = dispatchExecutions(board, epoch);
  const attempts = new Set<string>();
  for (const execution of actual) {
    if (execution.active) attempts.add(execution.active.attemptId);
    for (const entry of execution.history) if (entry.attemptId) attempts.add(entry.attemptId);
  }
  const sealedBatches = board.sealedBatches?.filter(batch => attempts.has(batch.producerAttemptId));
  const batches = new Set(sealedBatches?.map(batch => batch.batchId));
  const publications = board.publications?.filter(batch => batches.has(batch.batchId) || batch.attemptIds.some(id => attempts.has(id)));
  for (const publication of publications ?? []) batches.add(publication.batchId);
  const supervision = board.supervision;
  const ws = board.workspace!;
  const view: Board = { ...board, dispatchHistory: undefined, executions: actual, goalHistory: versions,
    tickets: past ? snapshot?.tickets ?? [] : board.tickets.filter(ticket => ticket.recordEpoch === epoch),
    preparations: board.preparations?.filter(job => job.runEpoch === epoch), todos: board.todos?.filter(plan => plan.runEpoch === epoch),
    supervision: supervision && { current: supervision.current?.epoch === epoch ? supervision.current : undefined,
      history: supervision.history.filter(report => report.epoch === epoch), final: supervision.final?.epoch === epoch ? supervision.final : undefined },
    control: board.control && { ...board.control, feedback: prior && !prior.snapshot || past && !snapshot ? [] :
      board.control.feedback.slice(prior?.snapshot?.feedbackCount ?? 0, snapshot?.feedbackCount) },
    sealedBatches, publications, worktreeWritebacks: board.worktreeWritebacks?.filter(write => write.batchIds.some(id => batches.has(id))),
    teamDelivery: past ? snapshot?.delivery : currentDelivery(board) };
  if (past) {
    view.goal = past.teamTask;
    view.projectGoal = past.projectGoal;
    view.goalPlan = versions?.find(item => item.goalPlan.revision === past.goalRevision)?.goalPlan;
    view.workspace = { goalId: ws.goalId, protocol: ws.protocol, root: ws.root, rootIdentity: ws.rootIdentity,
      targetRef: ws.targetRef, teamName: past.teamName, coordinatorMember: snapshot?.coordinator, runEpoch: epoch,
      goalRev: past.goalRevision ?? 0, head: snapshot?.head, realRev: snapshot?.realRev };
    view.closed = true;
    view.groups = undefined;
    view.publicationPending = undefined;
    view.teamDeliveryPending = undefined;
    view.delivery = undefined;
    view.requiredChecks = undefined;
  }
  return { board: view, past };
}
