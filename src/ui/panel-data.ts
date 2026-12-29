import guidance from '../../prompts/guidance.json';
import type { Database } from 'bun:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { checkPath, isWorktreeInternal } from '../baseline/baseline-git.ts';
import { collaborationPage, type ChangeNotice, type FileConflict } from '../collaboration/collaboration.ts';
import type { FileDelta, Fragment, Span } from '../collaboration/contribution-replay.ts';
import { publicRequiredChecks } from '../collaboration/submission-check.ts';
import { preparationOwnerState, projectPreparations, type PreparationOwnerState, type PreparationProjection, type PreparationView } from '../host/preparations.ts';
import { attemptSuperseded, feedbackStatus } from '../planning/control.ts';
import type { Assignment, Board, RecordEntry, Report } from '../planning/model.ts';
import { effectiveGoal, executionStatus, executions, teamMemberName } from '../planning/plan.ts';
import { publicPlans, type PublicTeamPlan } from '../planning/team-todo.ts';
import type { LegacyInputBoard } from '../publication/legacy-input.ts';
import { readTeamDelivery } from '../publication/team-delivery.ts';
import { isUnsealedSubmission, publicationProgress, readPublicationPlan, sealedSourceIds, type Publication, type PublicationPlan } from '../publication/publication-state.ts';
import { firstInputHistoryFormat } from '../storage/control-db.ts';
import { externalRealInputs, realInputCount } from '../storage/input-history.ts';
import { teamNameOf } from '../storage/workspace-store.ts';
import { latestGitReport, type OmpTaskActivity, type ProgressReport } from '../supervision/reports.ts';
import type { TeamOverview } from '../tools/plan-tools.ts';
import { localDiagnostics } from '../tools/recovery.ts';
import { ContributionError, fragmentHistory, readLedger, unfinished, type LedgerTransaction } from '../workspace/checkpoints.ts';
import { nativeWorkspaceGroup, stoppedWorkspaceTail } from '../workspace/workspace.ts';
import { clean } from './text.ts';
import type { PanelLine, PanelLink, PanelPage, PanelRow, Tone } from './types.ts';

export const sharedPanelTabs = ['成员', '任务', '变更', '交付', '记录'] as const;
const views = { member: 0, task: 1, change: 2, delivery: 3, record: 4 } as const;
const unknown = 'Not established';
const list = (values: readonly string[] | undefined, empty = 'None recorded') => values?.length ? values.join(', ') : empty;
const id = (...parts: (string | number)[]) => JSON.stringify(parts);
const unique = <T>(values: Iterable<T>) => [...new Set(values)];
const link = (tab: number, key: string, label: string): PanelLink => ({ tab, key, label });
const groupLink = (key: string) => link(views.task, id('group', key), `小组 ${key}`);
const ticketLink = (key: string) => link(views.task, id('ticket', key), `工单 ${key}`);
const executionLink = (key: string) => link(views.task, id('execution', key), `实际执行 ${key}`);
const batchLink = (key: string) => link(views.delivery, id('batch', key), `交件批次 ${key}`);
const reportLink = (key: number) => link(views.record, id('report', key), `报告 #${key}`);
const jobLink = (key: string, name: string) => link(views.record, id('job', key), `原生任务 ${name}`);
const gitLink = link(views.delivery, 'git', 'Git 交付');

function row(key: string, title: string, subtitle: string | undefined, detail: () => string[], related?: () => PanelLink[],
  presentation: Pick<PanelRow, 'group' | 'status' | 'ref' | 'preview' | 'preferred' | 'tone'> = {}): PanelRow {
  const text = (value?: string) => value === undefined ? undefined : clean(value);
  return {
    ...presentation, key, title: clean(title), subtitle: text(subtitle), group: text(presentation.group),
    status: text(presentation.status), ref: text(presentation.ref), detail, links: related,
  };
}

const section = (text: string): PanelLine => ({ text, kind: 'section' });
const line = (text: string, tone?: Tone): PanelLine => ({ text, tone });
const launchStates = { preparing: '准备中', ready: '已就绪，待入会', admitted: '已入会', cleaning: '正在清理', settled: '已结清' } as const;
const deliveryStates = { delivered: '已交付', no_change: '无新增交付', conflict: '落盘冲突', partial: '部分交付', recovery_required: '需恢复' } as const;

export function createProjectPanelData(teams: TeamOverview[], open: (teamId: string) => void, starting: boolean, previous?: string) {
  const rows = teams.map(team => {
    const { teamId, teamName, teamTask, goal, updatedAt, runEpoch, closed, controlMode, coordinatorLaunch, executions,
      totalExecutions, progress, branchConflicts, mainRev, delivery, reportedGit, recovery } = team;
    const label = teamName ?? teamId;
    const status = closed ? '已归档' : controlMode === 'paused' ? '已暂停' : controlMode === 'stopping' ? '正在停止'
      : controlMode === 'stopped' ? '已停止' : coordinatorLaunch ? launchStates[coordinatorLaunch.phase] : '未确认在线';
    const blocked = executions.filter(execution => execution.status === 'blocked');
    const blockedText = blocked.length ? `受阻：${list(blocked.map(execution => execution.name))}` : undefined;
    const conflictText = branchConflicts.length ? `分支冲突：${branchConflicts.length} 项` : undefined;
    const recoveryCommand = `/reconcile status ${teamId}`;
    return {
      ...row(teamId, label, teamTask, () => [
        `团队任务：${teamTask}`, ...(goal !== teamTask ? [`当前目标：${goal}`] : []),
        `工作区 ID：${teamId} · 轮次 ${runEpoch}`, `最近活动：${updatedAt === undefined ? '未记录' : new Date(updatedAt).toISOString()}`,
        `状态：${status}`, ...(!team.owned ? ['只读记录；当前会话未核实此团队的实时作业。'] : []),
        ...(coordinatorLaunch ? [`协调者启动状态：${launchStates[coordinatorLaunch.phase]}`] : []),
        ...(coordinatorLaunch?.failure ? [`启动失败：${coordinatorLaunch.failure}`] : []),
        ...(progress ? [`报告 #${progress.reportId}：${progress.summary}`, `下一步：${progress.next}`] : []),
        ...(blockedText ? [blockedText] : []),
        `实际执行：${totalExecutions} 项`, ...executions.map(execution => `${execution.name} · ${execution.status}`),
        ...branchConflicts.map(conflict => `${conflict.groupId} · ${conflict.scope} / ${conflict.kind} · ${paths(conflict.paths)}`),
        ...(mainRev ? [`虚拟主线：${mainRev}`] : []),
        ...(delivery ? [`${deliveryStates[delivery.state]} · 实际写入 ${delivery.written} 路径 · 未完成 ${delivery.remaining} 路径`] : []),
        ...(reportedGit ? [`协调者自报 Git：${reportedGit.state}${reportedGit.state === 'committed' ? ` · ${reportedGit.commit}` : ''}（未独立核验）`] : []),
        ...(recovery ? ['有未结恢复或落盘记录。'] : []),
        `核对恢复：${recoveryCommand}`, ...(teamName ? [`确认旧作业停止后，用原任务名 ${teamName} 恢复；不同名字创建新团队。`] : []),
        '列出或预览清理：/workspace；退出不会删除工作区。',
      ], undefined, {
        status, ref: teamId, preferred: teamId === previous,
        tone: blocked.length || branchConflicts.length || coordinatorLaunch?.failure || recovery ? 'warning' : 'muted',
        preview: () => [line(teamTask), ...(progress ? [line(`报告 #${progress.reportId}：${progress.summary}`)] : []),
          ...(coordinatorLaunch?.failure ? [line(coordinatorLaunch.failure, 'warning')] : []),
          ...(blockedText ? [line(blockedText, 'warning')] : []), ...(conflictText ? [line(conflictText, 'warning')] : []),
          ...(recovery ? [line(`需核对：${recoveryCommand}`, 'warning')] : [])],
      }),
      open: () => open(teamId),
    };
  });
  const page: PanelPage = { rows, empty: starting ? '正在准备团队工作区。' : '暂无团队。运行 /workspace 管理工作区。' };
  return { data: () => page, members: [], goal: teams[0]?.projectGoal ?? '',
    state: { text: rows.length ? `${rows.length} 个团队` : starting ? '启动中' : '暂无团队', tone: 'muted' as const } };
}
const stateNames = {
  pending: '待处理', ready: '待执行', running: '执行中', in_progress: '执行中', blocked: '受阻', submitted: '已交件',
  rework: '待返工', done: '已完成', completed: '已完成', cancelled: '已取消', reserved: '已预留', starting: '启动中',
  accepted: '原生任务已接收', unknown: '待核实', stale: '已过期', active: '执行中', draining: '收尾中',
  sealed: '已封存', released: '已结束', interrupted: '已中断', submit: '已提交报告',
} as const;
const stateTone = (state?: keyof typeof stateNames): Tone => {
  switch (state) {
    case 'running': case 'active': case 'in_progress': return 'accent';
    case 'blocked': case 'stale': case 'unknown': case 'rework': return 'warning';
    case 'done': case 'completed': case 'submitted': case 'submit': return 'success';
    default: return 'muted';
  }
};
const stateName = (state?: keyof typeof stateNames) => state === undefined ? '未记录' : stateNames[state];

function pathVisible(path: string) {
  if (isWorktreeInternal(path)) return false;
  try { checkPath(path); return true; } catch { return false; }
}
const paths = (values?: readonly string[]) => list(values?.filter(pathVisible), values?.length ? 'Redacted' : 'None recorded');
function deltaPaths(files: readonly FileDelta[]): string[] {
  const result = new Set<string>();
  for (const { path, before, after } of files) {
    result.add(path);
    if (before) result.add(before.path);
    if (after) result.add(after.path);
  }
  return [...result];
}

function pathPreview(values: readonly string[] | ReadonlySet<string>, status: string, tone: Tone): PanelLine[] {
  const result: PanelLine[] = [];
  let count = 0;
  let redacted = false;
  for (const path of values) {
    if (!pathVisible(path)) { redacted = true; continue; }
    if (++count <= 6) result.push({ text: path, kind: 'file', tone, meta: status });
  }
  if (count > 6) result.push(line(`还有 ${count - 6} 个路径，详见完整记录。`, 'muted'));
  return result.length ? result : [line(redacted ? '没有可显示的路径。' : '没有记录文件路径。', 'muted')];
}

function pathLabel(values: readonly string[], fallback: string) {
  return values.find(pathVisible) ?? fallback;
}

function planDetails(plans: readonly PublicTeamPlan[]) {
  return plans.map(plan =>
    `Plan: ${plan.historical ? 'historical' : 'current'} r${plan.revision} · Epoch ${plan.runEpoch || unknown}${plan.legacy ? ' · Pre-upgrade record' : ''}`);
}

function planPreview(plans: readonly PublicTeamPlan[]): PanelLine[] {
  if (!plans.length) return [section('执行计划'), line('尚未记录计划。', 'muted')];
  return plans.flatMap(plan => {
    let done = 0;
    let total = 0;
    for (const phase of plan.list) {
      total += phase.items.length;
      for (const item of phase.items) if (item.status === 'completed') done++;
    }
    return [
      { ...section(`${plan.historical ? '历史计划' : '执行计划'} r${plan.revision}`), progress: { done, total } },
      ...plan.list.flatMap((phase): PanelLine[] => !phase.items.length ? [] : [
        line(phase.phase, 'muted'),
        ...phase.items.map((item): PanelLine => ({
          text: item.reason ? `${item.task} · ${item.reason}` : item.task,
          kind: item.status === 'blocked' ? 'pending' : item.status,
          tone: item.status === 'abandoned' ? 'muted' : stateTone(item.status),
          meta: item.status === 'abandoned' ? '已放弃' : stateName(item.status),
        })),
      ]),
      ...(!total ? [line('没有计划步骤。', 'muted')] : []),
    ];
  });
}

function admission(attempt: Assignment) {
  if (attempt.sid) return 'Expert admission confirmed';
  return attempt.nativeJob ? 'Native task accepted · Admission not confirmed' : 'Admission not confirmed';
}

function goalPin(revision?: number) {
  return revision === undefined ? unknown : revision === 0 ? 'Startup (unversioned)' : `r${revision}`;
}

function attemptDetails(attempt: Assignment, stale: boolean) {
  const source = attempt.roleSource;
  const origin = source?.kind === 'agent' ? `OMP Agent · ${source.name}` :
    source?.kind === 'task' ? 'Temporary task' : unknown;
  return [
    `Expert source: ${origin}${source?.source ? ` · ${source.source}` : ''}`,
    ...(source?.digest ? [`Role definition: ${source.digest}`] : []),
    `Attempt goal: ${goalPin(attempt.goalRevision)}`,
    ...conditionPins(attempt.conditionRevisions),
    ...(stale ? ['Superseded: not evidence for the current requirements.'] : []),
  ];
}

function conditionPins(pins?: Record<string, number>) {
  if (!pins) return [];
  return [`Condition revisions: ${list(Object.entries(pins).map(([key, rev]) => `${key} r${rev}`), 'None applicable')}`];
}

function ompState(task: Pick<OmpTaskActivity, 'status' | 'currentTool' | 'toolCount'>) {
  return `${task.status}${task.currentTool ? ` · ${task.currentTool}` : ''}` +
    `${task.toolCount === undefined ? '' : ` · ${task.toolCount} tool ${task.toolCount === 1 ? 'call' : 'calls'}`}`;
}

function jobCounts({ preparing, admitted, cancelPending, cleaning }: PreparationProjection['counts']) {
  return `${preparing} preparing · ${admitted} admitted · ${cancelPending} cancellation pending · ${cleaning} cleaning`;
}

function jobState(job: PreparationView) {
  if (job.needsVerification) return 'Verification needed';
  if (job.phase === 'settled') return job.admittedAt === undefined ? 'Settled · Not admitted' : 'Settled';
  if (job.cancelPending ?? (job.cancelRequestedAt !== undefined && (job.cancelledJob ?? job.native)?.endTime === undefined &&
      job.outstanding.includes('native-job'))) return 'Cancellation requested · Pending confirmation';
  if (job.phase === 'cleaning') return 'Cleaning · Resource release not established';
  if (job.phase === 'admitted') return 'Admitted';
  return job.phase === 'preparing' ? 'Preparing · Not admitted' : 'Requested · Acceptance not verified';
}

function jobStatus(job: PreparationView) {
  if (job.needsVerification) return '待核实';
  if (job.phase === 'settled') return job.admittedAt === undefined ? '已结束（未接入）' : '已结束';
  if (job.cancelPending) return '待确认取消';
  if (job.phase === 'cleaning') return '清理中';
  if (job.phase === 'admitted') return '已接入';
  return job.phase === 'preparing' ? '准备中' : '待确认接收';
}

function jobSummary({ preparing, admitted, cancelPending, cleaning }: PreparationProjection['counts']) {
  return `准备 ${preparing} · 接入 ${admitted} · 待确认取消 ${cancelPending} · 清理 ${cleaning}`;
}

function jobDetail(job: PreparationView) {
  const { native, cancelledJob, blocker, lastFailure, next } = job;
  const waiting = !job.needsVerification && job.cancelRequestedAt === undefined &&
    (job.phase === 'preparing' || job.phase === 'requested');
  const priorTimeout = !waiting && job.events?.findLast(event => event.kind === 'blocked');
  return [
    `State: ${jobState(job)}`, `Stage: ${job.stage}`,
    `Run ${job.runEpoch} · Group: ${job.group ?? unknown} · Request: ${job.callId}`,
    ...(cancelledJob ? [`Cancellation target: ${cancelledJob.id} · Generation ${cancelledJob.generation} · Owner ${cancelledJob.ownerId}`,
      `Cancellation target status: ${cancelledJob.status}`] : []),
    ...(native ? [`${cancelledJob ? 'Original native job' : 'Native job'}: ${native.id} · Generation ${native.generation} · Owner ${native.ownerId}`,
      `${cancelledJob ? 'Original status' : 'Observed status'}: ${native.status}`] : ['Native acceptance: Not verified']),
    ...(job.executionId && job.attemptId ? [`Execution: ${job.executionId} · Attempt: ${job.attemptId}`] : []),
    `Last recorded progress: ${new Date(job.progressAt).toISOString()}`,
    ...(waiting ? [`Recorded wait: ${typeof job.waitMs === 'number' ? `${Math.floor(job.waitMs / 1000)} s` : unknown}`] : []),
    ...(job.outstanding.length ? [`Outstanding: ${job.outstanding.join(', ')}`] : []),
    ...(blocker ? [`Reason: ${blocker.reason}`] : []), `Next: ${next}`,
    ...(lastFailure ? [`Prior failure: ${lastFailure.reason}`] : []),
    ...(priorTimeout ? [`Prior preparation timeout: ${new Date(priorTimeout.at).toISOString()}`] : []),
  ];
}

function span({ start, end, outputStart, outputEnd }: Span) { return `[${start}, ${end}) → [${outputStart}, ${outputEnd})`; }
function conflictDetails(conflict: FileConflict) {
  const ref = (file: FileConflict['baseRef']) => file === undefined ? unknown : file === null ? 'Absent' :
    pathVisible(file.path) ? `${file.path} · ${file.revision ? `file r${file.revision}` : 'metadata only'}` : 'Redacted';
  const scope = conflict.relation === 'within-group' ? 'Within-group' : conflict.relation === 'cross-group' ? 'Cross-group' : undefined;
  const authors = conflict.contributors.map(c => `${c.side ?? c.origin}: ${c.member} · Group ${c.groupId} · ` +
    `Execution ${c.executionId} · ${c.origin === 'draft' ? `fragment r${c.fragmentRevision}, save ${c.seq}` : c.revision}` +
    (c.paths?.length ? ` · ${paths(c.paths)}` : ''));
  return [`Conflict ${conflict.operation}/${conflict.kind}: ${conflict.reason}`, `Paths: ${paths(conflict.paths)}`,
    ...(scope ? [`Scope: ${scope}`] : []),
    ...(conflict.realInput ? [
      `Installed base: ${conflict.baseRev} · Shared target: ${conflict.targetRev}`,
      `Real input: ${conflict.realInput.previousRev} → ${conflict.realInput.revision}`,
      `Compared preimage: ${ref(conflict.baseRef)}`, `Local work r${conflict.workRev}: ${ref(conflict.oursRef)}`,
      `Compared incoming image: ${ref(conflict.theirsRef)}`,
    ] : [
      `Base (${conflict.baseRev}): ${ref(conflict.baseRef)}`, `Local work r${conflict.workRev}: ${ref(conflict.oursRef)}`,
      `${conflict.operation === 'save' ? 'Current file in installed view' : 'Target'} (${conflict.targetRev}): ${ref(conflict.theirsRef)}`,
    ]),
    ...(conflict.coordinates?.flatMap(item => [...(item.ours ? [`Local bytes: ${span(item.ours)}`] : []),
      ...(item.theirs ? [`Target bytes: ${span(item.theirs)}`] : [])]) ?? []),
    ...(conflict.external ? [`Verified external input${conflict.externalRevisions?.length ? `: ${conflict.externalRevisions.join(', ')}` : ''}`] : []),
    ...authors,
    ...(!conflict.external && !conflict.contributors.some(source => source.side === 'theirs') ? ['Target author: Not verified'] : []),
    'Advisory technical evidence; inspect the current files and revisions before retrying.'];
}

function attribution(fragment: Fragment) {
  // Retained ledger wire IDs identify executions, not business records.
  return `Author: ${fragment.member ? teamMemberName(fragment.member) : 'Unattributed'} · Execution ${fragment.ticketId ?? unknown} · ${fragment.id} · r${fragment.revision}`;
}

function allEvents(board: Board, db: Database) {
  const events: ChangeNotice[] = [];
  for (let cursor = 0;;) {
    const page = collaborationPage(board, db, { cursor });
    events.push(...page.items);
    if (page.items.length < 50) return events;
    cursor = page.nextCursor;
  }
}

function hasVerifiedBatch(batch: Publication, journal?: PublicationPlan) {
  return !!journal && journal.state === 'published' && journal.verified === true && journal.inFlight === undefined &&
    (journal.settlementRev ?? journal.treeRef) === batch.publishedRev && batch.treeRef === batch.publishedRev &&
    batch.previousRev !== batch.publishedRev && journal.sourceGroup === batch.sourceGroup && !!batch.files?.length &&
    batch.files.length === journal.items.length && isDeepStrictEqual(journal.attemptIds, batch.attemptIds) &&
    journal.items.length === journal.receipts.length && isDeepStrictEqual(journal.receipts, batch.diskReceipts);
}

/** A coordinator's report or an archived receipt, not a fresh read of Git. */
export function sharedDelivery(board: Board, startingCommit?: string) {
  const report = latestGitReport(board);
  const archive = board.closed ? board.delivery : undefined;
  const state = report ? `Coordinator reports: ${report.git.state}` : archive && archive.state !== 'pending' ?
    `Archived Git delivery: ${archive.state}` : 'Git delivery not reported';
  const reported = { committed: '已报告提交', no_change: '已报告无变更', not_committed: '报告未提交', blocked: '报告受阻' };
  const archived = { committed: '历史提交', no_change: '历史无变更', not_committed: '历史未提交', pending: '未报告' };
  const status = report ? reported[report.git.state] : archive ? archived[archive.state] : '未报告';
  return { state, status, detail: [
    `Status: ${state}`, `Startup branch: ${board.workspace?.targetRef ?? unknown}`, `Starting Git commit: ${startingCommit ?? unknown}`,
    ...(report ? [`Report #${report.id} · ${report.coordinator}${report.goalRevision === undefined ? '' : ` · Goal r${report.goalRevision}`}`,
      ...(report.goalRevision !== undefined && report.goalRevision !== board.goalPlan?.revision ? ['This report is for an earlier goal version.'] : []),
      ...(report.git.state === 'committed' ? [`Reported Git commit: ${report.git.commit}`] : []),
      report.summary, ...report.evidence, `Next: ${report.next}`] : []),
    ...(archive?.state === 'committed' || archive?.state === 'no_change' ?
      [`Archived Git commit: ${archive.commit}`, `Archived Git parent: ${archive.parent}`, `Archived Git tree: ${archive.tree}`] : []),
    'Conductor does not independently verify this Git report. Goal completion and worktree receipts are separate.',
  ] };
}

export type PanelReportReader = (executionId: string, attemptId: string, digest: string, batchId?: string) => Report | undefined;

function handoffDetails(preview: Report, full?: Report | null): string[] {
  const report = full ?? preview;
  const label = !full && preview.detail
    ? [full === null ? 'Full handoff report unavailable; showing preview.' : 'Handoff report preview; open details for full evidence.',
      'To retrieve an available original, copy the matching reportDetail from board into board_query.']
    : [];
  return [...label, report.summary, ...report.evidence];
}

export type PanelInputs = { format: number; count: number; rows: readonly PanelRow[] };
export function readPanelInputs(board: Board, db: Database, format: number, previous?: PanelInputs): PanelInputs {
  const legacy = format < firstInputHistoryFormat;
  if (legacy || previous?.format !== format) previous = undefined;
  const embedded = legacy ? (board as LegacyInputBoard).realInputs : undefined;
  const count = legacy ? embedded?.length ?? 0 : realInputCount(board);
  if (previous?.count === count) return previous;
  const newer = legacy ? embedded ?? [] : externalRealInputs(db, board, previous?.count ?? 0);
  const rows: PanelRow[] = [];
  for (let i = newer.length - 1; i >= 0; i--) {
    const input = newer[i]!;
    if (input.writebackId !== undefined) continue;
    const changed = deltaPaths(input.files);
    const detail = [`Paths: ${paths(changed)}`, `Real worktree: ${input.previousRev} → ${input.revision}`];
    rows.push(row(id('external', input.revision), pathLabel(changed, '外部文件变更'), '外部工作树输入', () => detail, undefined,
      { group: '真实工作树', status: '外部变更', ref: input.revision, tone: 'accent',
        preview: () => [section('外部文件变更'), ...pathPreview(changed, '外部变更', 'accent')] }));
  }
  if (previous && !rows.length) return { format, count, rows: previous.rows };
  return { format, count, rows: previous ? rows.concat(previous.rows) : rows };
}

export function createSharedPanelData(board: Board, db?: Database, startingCommit?: string, ompTasks?: readonly OmpTaskActivity[],
  owner: PreparationOwnerState = preparationOwnerState(board), realInputEvidence?: PanelInputs, readReport?: PanelReportReader,
  reportIssueAvailable?: boolean) {
  const pages: PanelPage[] = sharedPanelTabs.map(name => ({ rows: [], empty: `暂无${name === '成员' ? '成员信息' : `${name}记录`}。` }));
  const add = (tab: number, item: PanelRow) => pages[tab]!.rows.push(item);
  const ws = board.workspace;
  if (!ws || !db) {
    add(views.member, row('uninitialized', '暂无团队目标', undefined, () => [guidance.startGoal], undefined,
      { preview: () => [line('请在主会话启动团队目标。', 'muted')] }));
    return (tab: number) => pages[tab];
  }
  const records = board.tickets;
  const jobActivity = projectPreparations(board, owner);
  const coordinatorActive = !board.closed && owner === 'active';
  const jobsByGroup = Map.groupBy(jobActivity.items, job => job.group);
  const actual = executions(board);
  const groups = board.groups ?? [];
  const groupNames = new Map(groups.map(group => [group.groupId, group.name]));
  const actualIds = new Set(actual.map(execution => execution.id));
  const executionsByGroup = Map.groupBy(actual, execution => execution.groupId);
  const recordIds = new Set(records.map(record => record.id));
  const plans = publicPlans(board);
  const plansByAttempt = Map.groupBy(plans, plan => id(plan.executionId ?? plan.ticket ?? '', plan.runEpoch, plan.attemptId ?? ''));
  const observed = Map.groupBy(ompTasks ?? [], task => id(task.executionId, task.attemptId));
  const shownPlans = new Set<string>();
  const planLinks: PanelLink[] = [];
  const batches = board.sealedBatches ?? [];
  const batchIds = new Set([...batches.map(batch => batch.batchId), ...(board.publications ?? [])
    .filter(batch => batch.diskReceipts?.length).map(batch => batch.batchId)]);
  const groupLinks = new Map<string, PanelLink[]>();
  const forGroup = (group: string, target: PanelLink) => {
    const links = groupLinks.get(group);
    if (links) links.push(target);
    else groupLinks.set(group, [target]);
  };
  const toGroup = (group?: string) => group && groupNames.has(group) ? [groupLink(group)] : [];
  const toExecution = (key?: string | null) => key && actualIds.has(key) ? [executionLink(key)] : [];
  const memberLinks = new Map<string, PanelLink[]>();
  const memberRows = new Map<string, { current: PanelRow[]; historical: PanelRow[] }>();
  const addMember = (group: string, current: boolean, item: PanelRow) => {
    let bucket = memberRows.get(group);
    if (!bucket) memberRows.set(group, bucket = { current: [], historical: [] });
    (current ? bucket.current : bucket.historical).push(item);
  };
  const memberFiles = new Map<string, { paths: string[]; status: string; tone: Tone; target: PanelLink }[]>();
  const recordFiles = (group: string, fragments: readonly Fragment[], status: string, tone: Tone, target: PanelLink, effectPaths?: readonly string[]) => {
    const byAttempt = new Map<string, Set<string>>();
    const effect = effectPaths && new Set(effectPaths);
    for (const fragment of fragments) {
      if (!fragment.ticketId || !fragment.attemptId) continue;
      const key = id(group, fragment.ticketId, fragment.attemptId);
      let changed = byAttempt.get(key);
      if (!changed) byAttempt.set(key, changed = new Set());
      for (const path of deltaPaths(fragment.files)) if (!effect || effect.has(path)) changed.add(path);
    }
    for (const [key, changed] of byAttempt) {
      if (!changed.size) continue;
      let evidence = memberFiles.get(key);
      if (!evidence) memberFiles.set(key, evidence = []);
      evidence.push({ paths: [...changed], status, tone, target });
    }
  };
  const staleAttempts = new Set<string>();
  const delivery = sharedDelivery(board, startingCommit);
  const gitReport = latestGitReport(board);
  const goal = board.goalPlan;
  const completion = board.goalCompletions?.find(item => item.revision === goal?.revision);
  const goalState = !goal ? 'Goal not yet recorded' : completion ? 'Complete' : 'Not marked complete';
  const goalStatus = !goal ? '未定版' : completion ? '已完成' : '未标记完成';
  const goalVersions = board.goalHistory ?? [];
  const { text: effectiveText, source, userConditions } = effectiveGoal(board);
  const feedback = feedbackStatus(board);
  const goalLink = link(views.record, 'goal', '当前目标');
  const teamName = teamNameOf(board);
  const launch = ws.coordinatorLaunch;
  if (ws.nativeScope || launch) {
    const recovery = !!(ws.recovery || board.publicationPending || board.teamDeliveryPending);
    const reconcile = `/reconcile status ${ws.goalId}`;
    add(views.record, row('workspace-management', '工作区与恢复', teamName, () => [
      `Workspace ID: ${ws.goalId}`, `Run epoch: ${ws.runEpoch}`,
      ...(launch ? [`Coordinator launch: ${launchStates[launch.phase]}`, ...(launch.failure ? [`Launch failure: ${launch.failure}`] : [])] : []),
      ...(recovery ? ['Unsettled recovery or worktree delivery is recorded.'] : []),
      `Inspect recovery: ${reconcile}`,
      ...(teamName ? [`After the old jobs stop, resume by using the same native task name: ${teamName}.`] : []),
      'Use /workspace to list workspaces or preview cleanup. Exiting preserves this workspace; /collect-team only reclaims unreferenced objects.',
    ], undefined, { group: '诊断', status: recovery ? '需核对恢复' : '只读',
      tone: recovery || launch?.failure ? 'warning' : 'muted',
      preview: () => [line(`恢复状态：${reconcile}`), line('清理预览：/workspace')] }));
  }
  add(views.record, row(goalLink.key, goalLink.label, effectiveText, () => [
    `Goal status: ${goalState}`, ...(completion ? [`Completed at: ${new Date(completion.completedAt).toISOString()}`] : []),
    ...(source ? [`Goal source: ${source.kind}${source.feedbackId === undefined ? '' : ` #${source.feedbackId}`}`,
      ...(source.text !== effectiveText ? [`Source text: ${source.text}`] : [])] : []),
    `User constraints: ${list(userConditions.constraints)}`, `User exclusions: ${list(userConditions.exclusions)}`,
    ...(userConditions.conditions?.map(condition => `Condition ${condition.id} r${condition.revision} · ${list(condition.memberNames, 'All members')}: ${condition.text}`) ?? []),
    `Ticket records: ${records.length} · Actual executions: ${actual.length}`, `Git: ${delivery.state}`,
    ...(goal && goal.text !== board.goal ? [`Historical startup goal: ${board.goal}`] : []),
    ...goalVersions.toReversed().filter(version => version.goalPlan.revision !== goal?.revision).map(({ goalPlan, source }) =>
      `Historical goal source r${goalPlan.revision} · ${source.kind}${source.feedbackId === undefined ? '' : ` #${source.feedbackId}`}: ${source.text}`),
  ], () => [gitLink, ...(source?.feedbackId !== undefined && feedback.some(item => item.feedbackId === source.feedbackId)
    ? [link(views.record, id('feedback', source.feedbackId), `反馈 #${source.feedbackId}`)] : [])], {
    group: '目标与条件', status: goalStatus, ref: goal && `r${goal.revision}`, tone: completion ? 'success' : 'muted',
    preview: () => [line(effectiveText),
      ...(userConditions.constraints?.map(text => line(`限制：${text}`)) ?? []),
      ...(userConditions.exclusions?.map(text => line(`不包含：${text}`)) ?? []),
      ...(userConditions.conditions?.map(condition => line(`${condition.memberNames?.join('、') || '全体成员'}：${condition.text}`)) ?? [])],
  }));

  if (reportIssueAvailable !== undefined) {
    const diagnostic = localDiagnostics(board, db, reportIssueAvailable);
    add(views.record, row('local-diagnostics', '本地诊断', undefined, () => [
      `Run epoch: ${diagnostic.runEpoch} · Stage: ${diagnostic.stage}`,
      `Last recorded progress: ${diagnostic.lastProgressAt === null ? 'Unknown' : new Date(diagnostic.lastProgressAt).toISOString()}`,
      ...(diagnostic.blocker ? [`Blocker (${diagnostic.blocker.category}): ${diagnostic.blocker.reason}`] : []),
      `Local evidence: ${diagnostic.evidence.path}`,
      diagnostic.reportIssue.message,
      `Next: ${diagnostic.nextStep}`,
      ...diagnostic.groups.map(group => `${group.groupId} · Mount generation ${group.mountGeneration} · ${group.stage}`),
    ], undefined, { group: '诊断', status: diagnostic.blocker ? '受阻' : '已记录', tone: diagnostic.blocker ? 'warning' : 'muted',
      preview: () => [line(`本地证据：${diagnostic.evidence.path}`), ...(diagnostic.blocker ? [line(diagnostic.blocker.reason, 'warning')] : [])] }));
  }

  if (jobActivity.items.length) {
    const { items, counts, blockers } = jobActivity;
    add(views.record, row('jobs', '原生任务', jobSummary(counts), () => [
      jobCounts(counts), 'Admission does not imply continuous execution. A cancellation request or native result does not prove resource release.',
      ...(blockers.length ? ['Some jobs still need attention. Inspect their recorded reasons and next steps.'] : []),
    ], () => blockers.map(job => jobLink(job.id, job.name)), { group: '原生任务', status: blockers.length ? '待处理' : undefined,
      tone: blockers.length ? 'warning' : 'muted', preview: () => [line(jobSummary(counts)), line('接入、取消请求或原生结果均不代表资源已释放。', 'muted')] }));
    for (const settled of [false, true]) {
      for (let i = items.length - 1; i >= 0; i--) {
        const job = items[i]!;
        if ((job.phase === 'settled') !== settled) continue;
        const entry = jobLink(job.id, job.name);
        add(views.record, row(entry.key, job.name, job.group, () => jobDetail(job),
          () => [...toGroup(job.group), ...toExecution(job.executionId)],
          { group: '原生任务', status: jobStatus(job), tone: job.blocker || job.needsVerification || job.cancelPending ? 'warning' : 'muted',
            preview: () => [line(`原生任务状态：${jobStatus(job)}`), ...(job.blocker ? [line(job.blocker.reason, 'warning')] : [])] }));
      }
    }
  }

  const currentReport = board.supervision?.current;
  if (teamName || ws.coordinatorMember || launch) {
    const current = plans.filter(plan => plan.phase === 'coordinator' && !plan.historical);
    const key = id('coordinator', ws.runEpoch);
    const author = teamName ?? (ws.coordinatorMember ? teamMemberName(ws.coordinatorMember) : '协调者');
    const latest = currentReport?.epoch === ws.runEpoch && currentReport.coordinator === ws.coordinatorMember ? currentReport : undefined;
    for (const plan of current) shownPlans.add(plan.ownerKey);
    if (current.length) planLinks.push(link(views.member, key, `协调者计划 · ${author}`));
    add(views.member, row(key, author, current[0]?.list[0]?.items[0]?.task ?? latest?.summary, () => [
      `Authority: ${coordinatorActive ? 'Registered' : unknown}`,
      ...(launch ? [`Launch phase: ${launchStates[launch.phase]}`, ...(launch.failure ? [`Launch failure: ${launch.failure}`] : [])] : []),
      ...(current.length ? ['Coordinator-authored plan (not user constraints)'] : []), ...planDetails(current),
    ], () => [goalLink, ...(latest ? [reportLink(latest.id)] : [])], {
      group: '协调者', status: launch?.failure ? '启动失败' : coordinatorActive ? '协调中' : launch ? launchStates[launch.phase] : '未确认在线',
      tone: launch?.failure ? 'warning' : coordinatorActive ? 'accent' : 'muted',
      preview: () => [
        ...(launch ? [line(`启动状态：${launchStates[launch.phase]}`), ...(launch.failure ? [line(launch.failure, 'warning')] : [])] : []),
        ...planPreview(current), ...(latest ? [section('最近汇报'), line(`报告 #${latest.id}：${latest.summary}`)] : []),
      ],
    }));
  }
  const recordsByExecution = new Map<string, typeof records>();
  const recordsByAttempt = new Map<string, typeof records>();
  for (const record of records) {
    for (const [index, keys] of [[recordsByExecution, record.executionIds], [recordsByAttempt, record.attemptIds]] as const) {
      for (const key of keys ?? []) {
        let citations = index.get(key);
        if (!citations) index.set(key, citations = []);
        citations.push(record);
      }
    }
  }
  for (const execution of actual) {
    const target = executionLink(execution.id);
    const active = coordinatorActive && execution.active?.runEpoch === ws.runEpoch ? execution.active : undefined;
    const state = executionStatus(execution, board);
    const latest = execution.active ?? execution.history.at(-1);
    const attemptLinks = new Map<string, PanelLink>();
    const executionRecords = recordsByExecution.get(execution.id) ?? [];
    const group = groupNames.get(execution.groupId) ?? execution.groupId;
    const attempts = execution.history.toReversed();
    if (execution.active) attempts.unshift(execution.active);
    for (const attempt of attempts) {
      const ref = attempt.attemptId ?? id(attempt.member, attempt.version);
      const key = id('member', execution.id, attempt.runEpoch ?? 0, ref);
      if (attemptLinks.has(key)) continue;
      const current = active === attempt;
      const stale = attemptSuperseded(board, execution, attempt);
      if (stale && attempt.attemptId) staleAttempts.add(attempt.attemptId);
      const summary = attempt === execution.active ? undefined : attempt as RecordEntry;
      const report = summary?.report;
      const owned = plansByAttempt.get(id(execution.id, attempt.runEpoch ?? 0, ref)) ?? [];
      const activity = attempt.runEpoch === ws.runEpoch ? observed.get(id(execution.id, ref)) : undefined;
      const memberName = execution.name;
      const member = link(views.member, key, `成员 ${memberName}`);
      if (attempt.attemptId) {
        let matches = memberLinks.get(attempt.attemptId);
        if (!matches) memberLinks.set(attempt.attemptId, matches = []);
        matches.push(member);
      }
      attemptLinks.set(key, member);
      if (owned.length) {
        for (const plan of owned) shownPlans.add(plan.ownerKey);
        planLinks.push(member);
      }
      const citations = unique([...(recordsByAttempt.get(ref) ?? []), ...executionRecords]);
      const batch = summary?.batchId;
      const batchTarget = batch && batchIds.has(batch) ? batchLink(batch) : undefined;
      const handoffTarget = report ? link(views.record, id('handoff', key), `交件报告 · ${memberName}`) : undefined;
      const readFull = report?.detail && attempt.attemptId && readReport
        ? readReport.bind(undefined, execution.id, attempt.attemptId, report.detail.digest, batch) : undefined;
      const searchDetail: PanelRow['searchDetail'] = readFull && report?.detail ? {
        version: id(ws.goalId, ws.runEpoch, execution.id, ref, batch ?? '', report.detail.digest),
        matches(query) {
          const full = readFull();
          if (!full) return null;
          return clean(full.summary).toLowerCase().includes(query) || full.evidence.some(text => clean(text).toLowerCase().includes(query));
        },
      } : undefined;
      const fileKey = id(execution.groupId, execution.id, ref);
      const memberState = stale ? 'stale' : current ? (attempt.sid ? attempt.state : state) : report?.outcome ?? attempt.state;
      const preferred = current && !!attempt.sid && attempt.state === 'active' && !stale;
      const memberDetail = (full?: Report | null) => [
        `Member: ${attempt.member}`, `Execution: ${execution.id} · Attempt: ${ref}`,
        `Group: ${execution.groupId} · ${current ? admission(attempt) : 'Historical attempt; not live'}`,
        ...attemptDetails(attempt, stale),
        ...(activity?.map(task => `OMP activity: ${ompState(task)}`) ?? []),
        ...planDetails(owned),
        ...(memberFiles.get(fileKey)?.map(item => `${item.status} · ${paths(item.paths)}`) ?? []),
        ...(report ? [`Outcome: ${report.outcome}`, ...handoffDetails(report, full)] : []),
      ];
      const memberRow = row(key, memberName, citations[0]?.title ?? owned[0]?.list[0]?.items[0]?.task ?? report?.summary, memberDetail,
      () => [target, ...toGroup(execution.groupId), ...citations.map(citation => ticketLink(citation.id)),
        ...(handoffTarget ? [handoffTarget] : []), ...(batchTarget ? [batchTarget] : []),
        ...(memberFiles.get(fileKey)?.filter(item => item.target.key !== batchTarget?.key).map(item => item.target) ?? [])], {
        group, preferred, ref: citations[0]?.id ?? execution.id,
        status: current || stale || report ? stateName(memberState) : '历史记录', tone: stateTone(memberState),
        preview: () => {
          const files = memberFiles.get(fileKey);
          const byStatus = new Map<string, { paths: Set<string>; tone: Tone }>();
          for (const item of files ?? []) {
            let bucket = byStatus.get(item.status);
            if (!bucket) byStatus.set(item.status, bucket = { paths: new Set(), tone: item.tone });
            for (const path of item.paths) bucket.paths.add(path);
          }
          return [
            ...(!current ? [line('历史尝试，不代表当前执行。', 'muted')] : [line(attempt.sid ? '专家已接入。' : '尚未确认专家接入。', 'muted')]),
            ...(stale ? [line('不适用于当前目标条件。', 'warning')] : []),
            ...(activity?.map(task => line(`原生活动${task.currentTool ? `：当前工具 ${task.currentTool}` : ''}${task.toolCount === undefined ? '' : ` · ${task.toolCount} 次工具调用`}`)) ?? []),
            ...planPreview(owned),
            ...(byStatus.size ? [section('文件变更'), ...[...byStatus].flatMap(([status, item]) => pathPreview(item.paths, status, item.tone))] : []),
            ...(report ? [section('交件报告'), line(report.summary, stateTone(report.outcome))] : []),
          ];
        },
      });
      if (readFull) {
        memberRow.expandedDetail = () => memberDetail(readFull() ?? null);
        memberRow.searchDetail = searchDetail;
      }
      addMember(execution.groupId, current, memberRow);
      if (report && handoffTarget) {
        const detail = (full?: Report | null) => [
          `Execution: ${execution.id} · Attempt: ${ref}`, ...handoffDetails(report, full),
          ...(batch ? [`Batch: ${batch}`] : []),
        ];
        const handoff = row(handoffTarget.key, handoffTarget.label, report.summary, detail,
          () => [target, member, ...(batchTarget ? [batchTarget] : [])], {
            group: '执行历史', status: stateName(report.outcome), ref: execution.id, tone: stateTone(report.outcome),
            preview: () => [line(report.summary), ...(report.detail ? [line('展开详情查看完整交件证据。', 'muted')] : [])],
          });
        if (readFull) {
          handoff.expandedDetail = () => detail(readFull() ?? null);
          handoff.searchDetail = searchDetail;
        }
        add(views.record, handoff);
      }
    }
    const unverified = !active && execution.active && state !== 'stale';
    const status = unverified ? '待核实' : stateName(state);
    add(views.task, row(target.key, execution.name, executionRecords[0]?.title ?? group, () => [
      `Execution status: ${state}${!active && execution.active ? ' (recorded, not verified live)' : ''}`,
      `Group: ${execution.groupId}`, ...(active ? [admission(active)] : ['No verified live attempt']),
      ...(latest ? [...(!active ? ['Latest recorded attempt:'] : []), ...attemptDetails(latest, state === 'stale')] : []),
      ...(execution.reason ? [execution.reason] : []),
      ...execution.history.map(attempt => `${attempt.member} · ${attempt.report?.outcome ?? attempt.state ?? unknown}`),
    ], () => [...toGroup(execution.groupId), ...attemptLinks.values(), ...executionRecords.map(record => ticketLink(record.id))], {
      group: '实际执行', status, ref: execution.id, tone: unverified ? 'warning' : stateTone(state),
      preview: () => [
        line(`小组：${group}`), line(active ? active.sid ? '专家已接入。' : '尚未确认专家接入。' : '未核实有在线尝试。', 'muted'),
        ...(execution.reason ? [line(execution.reason, stateTone(state))] : []),
      ],
    }));
    forGroup(execution.groupId, target);
  }
  for (const record of records) {
    const directExecutions = (record.executionIds ?? []).filter(key => actualIds.has(key));
    const linkedAttempts = (record.attemptIds ?? []).flatMap(key => memberLinks.get(key) ?? []);
    add(views.task, row(ticketLink(record.id).key, record.title, record.brief, () => [
      `Record status: ${record.recordStatus ?? unknown} · r${record.recordRev ?? 0}`, record.brief,
      `Assignee: ${record.assignee ?? unknown} · Group: ${record.groupId ?? unknown}`,
      ...(record.progress ? [`Recorded progress: ${record.progress}`] : []), ...(record.reason ? [record.reason] : []),
      ...(record.migrationWarning ? [record.migrationWarning] : []),
      `Dependencies (records only): ${list(record.depends)}`, `Execution references: ${list(record.executionIds)}`,
      `Attempt references: ${list(record.attemptIds)}`, `Handoff references: ${list(record.handoffIds)}`,
      'This record does not establish native activity, access, or delivery.',
    ], () => [...toGroup(record.groupId), ...record.depends.filter(key => recordIds.has(key)).map(ticketLink),
      ...directExecutions.map(executionLink), ...linkedAttempts, ...(record.handoffIds ?? []).filter(key => batchIds.has(key)).map(batchLink)], {
      group: '工单', status: stateName(record.recordStatus), ref: record.id, tone: stateTone(record.recordStatus),
      preview: () => [line(record.brief),
        ...(record.assignee ? [line(`负责人：${record.assignee}`)] : []),
        ...(record.progress ? [line(`已记录进度：${record.progress}`)] : []),
        ...(record.reason ? [line(record.reason, stateTone(record.recordStatus))] : [])],
    }));
    if (record.groupId) forGroup(record.groupId, ticketLink(record.id));
  }
  for (const plan of plans) {
    if (shownPlans.has(plan.ownerKey)) continue;
    const key = id('plan', plan.ownerKey);
    const title = `${plan.historical ? '历史计划' : '计划'} · ${teamMemberName(plan.member)}`;
    const ref = plan.executionId ?? plan.ticket;
    const group = plan.group ? groupNames.get(plan.group) ?? plan.group : '其他计划';
    addMember(plan.group ?? '', !plan.historical, row(key, title, plan.list[0]?.items[0]?.task, () => [
      `Owner: ${plan.member} · ${plan.phase}`, ...(plan.phase === 'coordinator' ? ['Coordinator-authored plan (not user constraints)'] : []),
      ...planDetails([plan]),
    ], undefined, { group, ref, status: plan.historical ? '历史记录' : '已记录', preview: () => planPreview([plan]) }));
    planLinks.push(link(views.member, key, title));
  }
  let preferredPicked = false;
  for (const { current, historical } of [...memberRows.values()].sort((a, b) => Number(!!b.current.length) - Number(!!a.current.length))) {
    for (const member of current) {
      if (member.preferred) {
        member.preferred = !preferredPicked;
        preferredPicked = true;
      }
      add(views.member, member);
    }
    for (const member of historical) add(views.member, member);
  }
  if (plans.length) add(views.record, row('plans', '团队计划', `已记录 ${plans.length} 份`, () =>
    ['Plans are separate from OMP activity, ticket records and delivery evidence. Open Members for the steps.'], () => planLinks,
    { group: '执行历史', preview: () => [line(`已记录 ${plans.length} 份计划，可关联到成员查看步骤。`)] }));
  if (ompTasks) add(views.record, row('omp', 'OMP 执行活动', `观察到 ${ompTasks.length} 项`, () =>
    ompTasks.length ? ompTasks.map(task => `${teamMemberName(task.member)} · ${task.executionId} · ${ompState(task)}`) :
      ['No matched expert attempts in the native job sample. See Native jobs for preparation and cleanup records.'],
    () => ompTasks.flatMap(task => memberLinks.get(task.attemptId) ?? []),
    { group: '原生任务', preview: () => [line(`匹配到 ${ompTasks.length} 项原生活动。准备与清理记录请查看原生任务。`)] }));

  const events = allEvents(board, db).reverse();
  const pendingByGroup = Map.groupBy(events.filter(event => event.kind === 'pending'), event => event.groupId);
  for (const group of groups) {
    const related = () => groupLinks.get(group.groupId) ?? [];
    const active = coordinatorActive ? (executionsByGroup.get(group.groupId) ?? [])
      .filter(execution => execution.active?.runEpoch === ws.runEpoch) : [];
    let ledger: LedgerTransaction | undefined;
    try { ledger = readLedger(board, db, group.groupId); }
    catch (error) { if (!(error instanceof ContributionError) || error.code !== 'AUDIT_UNKNOWN') throw error; }
    if (group.kind) {
      const main = group.kind === 'main';
      const pendingMerge = !main && !!group.fork && group.head !== (group.pushedHead ?? group.fork);
      const conflict = ledger?.state.branchConflict;
      const access = `teamId: ${ws.goalId}, groupId: ${group.groupId}`;
      const status = group.state === 'discarded' ? '已弃用' : conflict ? '分支冲突' : group.legacyDraft ? '旧草稿待恢复'
        : main ? group.head ? '已保存主线' : '主线未建立' : pendingMerge ? '已保存 · 未合入' : group.pushedHead ? '已合入主线' : '分支起点';
      const tone = conflict || group.legacyDraft || ledger?.state.fence || ledger?.state.issue ? 'warning' : 'muted';
      const head = group.head || unknown;
      let draft: string | undefined;
      const draftStatus = () => {
        if (draft !== undefined) return draft;
        try {
          const tail = ws.baselineId && stoppedWorkspaceTail(ws.root, ws.baselineId, nativeWorkspaceGroup(group.groupId, ws.nativeScope));
          if (tail && tail.generation === group.mountGeneration) return draft = tail.dirty ?
            'Workspace draft: native journal records unsaved changes.' : 'Workspace draft: no unsaved changes in the sampled native journal.';
        } catch { /* Unknown or inaccessible native journal data is not evidence of a clean workspace. */ }
        return draft = 'Workspace draft: no verified native journal for this generation.';
      };
      const detail = () => [
        `Group: ${group.groupId} · ${status}`, ...(group.purpose ? [group.purpose] : []),
        `Saved ${main ? 'mainline' : 'branch'} revision: ${head}`,
        ...(!main ? [`Fork: ${group.fork ?? unknown}`, `Branch revision merged to mainline: ${group.pushedHead ?? 'None recorded'}`] : []),
        `Current saved mainline: ${ws.head ?? unknown}`, `Checkpoint: ${ledger?.state.checkpoint?.id ?? unknown}`,
        draftStatus(), 'Uncaptured draft changes are not counted as saved or delivered.',
        ...(group.legacyDraft ? ['This retained legacy draft has not been converted into a saved branch.'] : []),
        ...(ledger?.state.fence || ledger?.state.issue || ledger?.state.branchInstall
          ? [`A branch operation needs verification. Read /reconcile status ${ws.goalId}.`] : []),
        `Read save and merge receipts with board_query (action: changes, ${access}).`,
        ...(active.length ? [`Current attempts: ${list(active.map(execution => execution.name))}`] : []),
      ];
      const branch = link(views.change, id('branch', group.groupId), `${main ? '虚拟主线' : '专家分支'} · ${group.name}`);
      const presentation = { status, ref: group.groupId, tone, preview: () => [
        line(`${main ? '已保存主线' : '已保存分支'}：${head}`),
        ...(!main && group.pushedHead ? [line(`已合入主线的分支版本：${group.pushedHead}`)] : []),
        line('草稿、虚拟合入与真实落盘分别记录。', 'muted'),
      ] } satisfies Pick<PanelRow, 'status' | 'ref' | 'tone' | 'preview'>;
      add(views.task, row(groupLink(group.groupId).key, group.name, group.purpose, detail,
        () => [branch, ...related(), ...(jobsByGroup.get(group.groupId)?.map(job => jobLink(job.id, job.name)) ?? [])],
        { group: '小组', ...presentation }));
      add(views.change, row(branch.key, branch.label, head, detail,
        () => [groupLink(group.groupId), ...related()], { group: '虚拟分支', ...presentation }));
      if (conflict && group.state !== 'discarded') {
        for (const [index, item] of conflict.conflicts.entries()) {
          const target = link(views.change, id('branch-conflict', group.groupId, index), `分支冲突 · ${pathLabel(item.paths, group.name)}`);
          add(views.change, row(target.key, target.label, `${group.name} · ${item.kind}`, () => [
            item.reason, `Paths: ${paths(item.paths)}`,
            `Scope: ${item.scope === 'draft' ? 'Retained draft' : 'Team mainline'}`,
            `Merge base: ${conflict.base} · Expert saved revision: ${conflict.source} · Mainline: ${conflict.main}`,
            `Read comparison evidence with board_query (action: conflicts, ${access}).`,
            'Inspect both sides before retrying handoff. No merge is inferred from a saved branch.',
          ], () => [branch, groupLink(group.groupId)], { group: '分支冲突', status: '待解决', tone: 'warning',
            preview: () => [...pathPreview(item.paths, '冲突', 'warning'), line(item.reason, 'warning')] }));
          forGroup(group.groupId, target);
        }
      }
      if (!group.legacyDraft) continue;
    }
    const retained = sealedSourceIds(board, group.groupId);
    const drafts = ledger ? fragmentHistory(ledger).filter(fragment => !retained.has(fragment.id)) : [];
    const operations = ledger ? unfinished(ledger) : [];
    const behind = !!ws.head && (group.syncedRev !== ws.head || group.head !== ws.head);
    const pending = pendingByGroup.get(group.groupId)?.find(event => event.targetRev === ws.head && event.baseRev === group.syncedRev && event.workRev === group.workRev);
    const sync = !ws.head ? 'Synchronization target not established' : behind ? 'Pending synchronization' : 'Synchronization applied';
    const status = !ws.head ? '未确认同步目标' : behind ? '待同步' : '已同步';
    const groupState = { planning: '规划中', active: '已启动', paused: '已暂停', discarded: '已弃用' }[group.state];
    if (!group.kind) add(views.task, row(groupLink(group.groupId).key, group.name, group.purpose, () => [
      group.purpose ?? 'No purpose recorded', `Configured members: ${list(group.memberNames)}`,
      `Current attempts: ${list(active.map(execution => `${execution.name} (${executionStatus(execution)})`))}`,
      `State: ${group.state}${group.reason ? ` · ${group.reason}` : ''}`, `Synchronization: ${sync}`,
      `Applied view: ${group.head} · Synchronized through: ${group.syncedRev} · Target: ${ws.head ?? unknown}`,
      `Confirmed real input: ${ws.realRev ?? unknown} · Work revision: ${group.workRev}`,
      ...(behind && pending ? [pending.summary] : []),
      ...(ledger?.state.issue ? [`Audit issue: ${ledger.state.issue.id} · Next: ${guidance.recoverCheckpoint}`] : []),
      ...(ledger?.state.fence ? ['Technical blocker: A provider operation still holds the branch fence.'] : []),
      `Checkpoint: ${ledger?.state.checkpoint?.id ?? unknown}`,
      `Unsealed drafts: ${ledger ? drafts.length : unknown} · Unsettled operations: ${ledger ? operations.length : unknown}`,
      ...(jobsByGroup.get(group.groupId)?.map(job => `${job.name}: ${jobState(job)} · ${job.stage}`) ?? []),
    ], () => [...related(), ...(jobsByGroup.get(group.groupId)?.map(job => jobLink(job.id, job.name)) ?? [])], {
      group: '小组', status, ref: group.groupId, tone: behind || ledger?.state.issue ? 'warning' : 'muted',
      preview: () => [
        line(`小组状态：${groupState}`), ...(group.purpose ? [line(group.purpose)] : []),
        line(`当前尝试 ${active.length} 项${ledger ? ` · 未封存记录 ${drafts.length} 项 · 待结算操作 ${operations.length} 项` : ''}`),
        ...(behind && pending ? [line(pending.summary, 'warning')] : []),
      ],
    }));
    for (const fragment of drafts) {
      const changed = deltaPaths(fragment.files);
      const key = id('draft', group.groupId, fragment.id);
      const target = link(views.change, key, `组内草稿 · ${pathLabel(changed, fragment.id)}`);
      const fragmentStatus = { eligible: '草稿', generated: '生成的草稿', failed: '操作失败', unauthorized: '未获授权', unknown: '待核实' }[fragment.status];
      add(views.change, row(key, pathLabel(changed, '组内草稿'), `${group.name} · ${fragment.member ? teamMemberName(fragment.member) : '作者未记录'}`, () => [
        attribution(fragment), `Paths: ${paths(changed)}`, `Operation: ${fragment.callId} · Recorded state: ${fragment.status}`,
        `Prerequisites: ${list(fragment.prerequisites)}`,
      ], () => [groupLink(group.groupId), ...toExecution(fragment.ticketId)], {
        group: '组内草稿', status: fragmentStatus, ref: fragment.id, tone: 'warning',
        preview: () => [section('组内草稿'), ...pathPreview(changed, fragmentStatus, 'warning'), line('这不是工作树落盘证据。', 'muted')],
      }));
      forGroup(group.groupId, target);
      recordFiles(group.groupId, [fragment], fragmentStatus, 'warning', target);
    }
    for (const operation of operations) {
      const target = link(views.record, id('operation', group.groupId, operation.callId), `待结算操作 · ${operation.callId}`);
      add(views.record, row(target.key, `待结算操作 · ${teamMemberName(operation.attempt.member)}`, group.name, () => [
        `Operation ${operation.callId}: ${operation.phase}`, `Paths: ${operation.paths === null ? 'Unscoped until audited' : paths(operation.paths)}`,
        `Native job IDs: ${list(operation.job?.ids, unknown)}`, `Operation checkpoint: ${operation.start.id} (sequence ${operation.start.seq})`,
        ...(operation.job?.terminal?.map(job => `${job.id}: ${job.status}`) ?? []),
      ], () => [groupLink(group.groupId), ...toExecution(operation.attempt.id)], {
        group: '诊断', status: '待结算', ref: operation.callId, tone: 'warning',
        preview: () => operation.paths === null ? [line('操作范围尚未审计。', 'muted')] : pathPreview(operation.paths, '待结算', 'warning'),
      }));
      forGroup(group.groupId, target);
    }
  }

  for (const [index, check] of publicRequiredChecks(board).entries()) {
    const status = { missing_definition: 'Missing bound definition', missing_evidence: 'No recorded evidence',
      historical_evidence_only: 'Only historical evidence recorded', evidence_recorded: 'Snapshot evidence recorded' }[check.status];
    const scope = check.scope === 'candidate' ? 'Final delivery input' : 'Development input';
    const label = { missing_definition: '缺少检查定义', missing_evidence: '未记录证据',
      historical_evidence_only: '仅有历史证据', evidence_recorded: '快照证据已记录' }[check.status];
    const scopeLabel = check.scope === 'candidate' ? '最终交付输入' : '开发输入';
    add(views.delivery, row(id('required-check', check.name, index), check.name, scopeLabel, () => [
      `Scope: ${scope}`, `Status: ${status}`,
      check.definitionDigest ? `Bound definition: ${check.definitionDigest}` : 'Supply the trusted definition with --checks-file at startup.',
      ...check.evidence.map(proof => `${proof.historical ? 'Historical batch' : 'Batch'} ${proof.batchId} · Checked tree ${proof.candidateTree}`),
      'Snapshot evidence does not establish that the check passed on the current final input.',
    ], () => check.evidence.filter(proof => batchIds.has(proof.batchId)).map(proof => batchLink(proof.batchId)),
    { group: '检查证据', status: label, tone: check.status === 'evidence_recorded' ? 'muted' : 'warning',
      preview: () => [line(`检查范围：${scopeLabel}`), line(label), line('快照证据不能证明当前最终输入已通过。', 'muted')] }));
  }

  const publications = new Map((board.publications ?? []).map(batch => [batch.batchId, batch]));
  for (const batch of batches.toReversed()) {
    const target = batchLink(batch.batchId);
    const publication = publications.get(batch.batchId);
    publications.delete(batch.batchId);
    const journal = readPublicationPlan(db, ws.goalId, batch.batchId);
    const verified = publication && hasVerifiedBatch(publication, journal);
    const historicalShare = !verified && (batch.historical || journal?.kind === 'seal' || !batch.realRev) &&
      journal?.kind !== 'handoff' && batch.sharedRev;
    const noWrite = journal?.kind === 'handoff' && journal.verified && !journal.items.length && !batch.paths.length;
    const unsealed = isUnsealedSubmission(batch);
    const incomplete = !verified && !noWrite && !historicalShare && !!(publication || journal?.kind === 'handoff');
    const state = verified ? (journal?.kind === 'handoff' ? 'Verified worktree handoff' : 'Historical worktree batch') :
      noWrite ? (batch.referencedBatchId ? 'Handoff references an earlier batch' : 'Handoff did not change worktree files') :
        historicalShare ? 'Historical virtual share' : incomplete ? 'Worktree evidence incomplete' : 'Retained historical batch';
    const status = verified ? '已落盘' : noWrite ? batch.referencedBatchId ? '引用早期批次' : '未写文件' :
      historicalShare ? '历史虚拟共享' : incomplete ? '落盘证据不完整' : '历史批次';
    const tone = verified ? 'success' : incomplete ? 'warning' : 'muted';
    const changed = unique([...(verified ? publication.paths : batch.paths), ...deltaPaths(verified ? publication.files : batch.files)]);
    add(views.delivery, row(target.key, batch.batchId, pathLabel(changed, groupNames.get(batch.sourceGroup) ?? batch.sourceGroup), () => [
      `Status: ${state}`, `Batch: ${batch.batchId} · Execution: ${batch.ticketId}`, `Paths: ${paths(changed)}`,
      ...(batch.goalRevision === undefined ? [] : [`Attempt goal: ${goalPin(batch.goalRevision)}`]),
      ...conditionPins(batch.conditionRevisions),
      ...(batch.issuerSuperseded || staleAttempts.has(batch.producerAttemptId) ? ['Superseded: not evidence for the current requirements.'] : []),
      ...(unsealed ? ['Submission did not seal the issuing attempt.'] : []),
      ...(batch.referencedBatchId ? [`Referenced batch: ${batch.referencedBatchId}`,
        ...(noWrite ? [`This ${unsealed ? '' : 'final '}receipt did not write worktree files.`] : [])] : []),
      ...(verified ? [`Worktree revision: ${publication.publishedRev}`, `Verified disk receipts: ${publication.diskReceipts.length}`] :
        historicalShare ? [`Virtual revision: ${historicalShare}`, `Paths shared: ${paths(batch.sharedPaths ?? batch.paths)}`,
          'The sharing receipt does not establish a worktree write.'] : []),
      ...batch.fragments.map(attribution), `Checks recorded for this batch: ${batch.checks.length}`, 'A worktree handoff is not a Git commit.',
    ], () => [...toGroup(batch.sourceGroup), ...toExecution(batch.ticketId),
      ...(batch.referencedBatchId && batchIds.has(batch.referencedBatchId) ? [batchLink(batch.referencedBatchId)] : []),
      ...(batch.checks.length ? [link(views.delivery, id('check', batch.batchId), `批次检查 · ${batch.batchId}`)] : [])], {
      group: '交件批次', status, tone, ref: batch.ticketId,
      preview: () => [section(batch.outcome === 'ready' ? '中间交件' : unsealed ? '提交未封存' : '最终交件'), ...pathPreview(changed, status, tone),
        line(`已记录 ${batch.checks.length} 项检查。此交件不等于 Git 提交。`, 'muted')],
    }));
    forGroup(batch.sourceGroup, target);
    if (changed.length) add(views.change, row(id('batch-paths', batch.batchId), pathLabel(changed, '批次文件'),
      `交件批次 ${batch.batchId}`, () => [`Status: ${state}`, `Paths: ${paths(changed)}`, ...batch.fragments.map(attribution)],
      () => [target], {
        group: verified ? '真实工作树' : '历史与待核实文件', status, ref: batch.batchId, tone,
        preview: () => pathPreview(changed, status, tone),
      }));
    if (!noWrite) recordFiles(batch.sourceGroup, batch.fragments, status, tone, target,
      historicalShare ? batch.sharedPaths ?? batch.paths : changed);
    if (batch.checks.length) {
      add(views.delivery, row(id('check', batch.batchId), `批次检查 · ${batch.batchId}`, groupNames.get(batch.sourceGroup) ?? batch.sourceGroup,
        () => batch.checks.map(check => `${check.name}: ${check.outcome} · Checked tree ${check.candidateTree}`), () => [target], {
          group: '检查证据', status: '快照证据', ref: batch.batchId, tone: 'muted',
          preview: () => [line(`此批次记录了 ${batch.checks.length} 项快照检查，不能证明最终交付输入已通过。`),
            ...batch.checks.map(check => line(check.name))],
        }));
    }
  }
  for (const batch of publications.values()) {
    if (!batch.diskReceipts?.length) continue;
    const verified = hasVerifiedBatch(batch, readPublicationPlan(db, ws.goalId, batch.batchId));
    const target = batchLink(batch.batchId);
    const changed = unique([...batch.paths, ...deltaPaths(batch.files)]);
    const status = verified ? '已落盘' : '落盘证据不完整';
    const tone = verified ? 'success' : 'warning';
    add(views.delivery, row(target.key, batch.batchId, '历史工作树批次', () => [
      `Recorded revision: ${batch.publishedRev}`, `Paths: ${paths(changed)}`, ...batch.fragments.map(attribution),
      verified ? `Verified disk receipts: ${batch.diskReceipts.length}` : 'Worktree evidence incomplete',
      'Historical worktree receipts are not a Git commit.',
    ], () => toGroup(batch.sourceGroup), { group: '交件批次', status, tone, preview: () => pathPreview(changed, status, tone) }));
    if (changed.length) add(views.change, row(id('batch-paths', batch.batchId), pathLabel(changed, '历史批次文件'), `交件批次 ${batch.batchId}`,
      () => [`Paths: ${paths(changed)}`], () => [target], {
        group: verified ? '真实工作树' : '历史与待核实文件', status, ref: batch.batchId, tone,
        preview: () => pathPreview(changed, status, tone),
      }));
    forGroup(batch.sourceGroup, target);
    recordFiles(batch.sourceGroup, batch.fragments, status, tone, target, changed);
  }
  for (const write of (board.worktreeWritebacks ?? []).toReversed()) {
    const changed = deltaPaths(write.files);
    const status = write.state === 'written_back' ? '历史写回' : '中止（有部分效果）';
    const tone = write.state === 'written_back' ? 'muted' : 'warning';
    add(views.change, row(id('archived-write', write.id), pathLabel(changed, '历史写回'), `历史工作树写回 ${write.id}`, () => [
      `Real worktree: ${write.previousRealRev} → ${write.realRev}`, `Paths: ${paths(changed)}`, `Disk receipts: ${write.receipts.length}`,
    ], () => write.batchIds.filter(key => batchIds.has(key)).map(batchLink),
    { group: '真实工作树', status, ref: write.id, tone, preview: () => pathPreview(changed, status, tone) }));
  }
  const inputs = realInputEvidence ?? readPanelInputs(board, db, firstInputHistoryFormat);
  for (const change of inputs.rows) add(views.change, change);
  const inputRevisions = new Set(inputs.rows.map(item => item.ref));
  const eventNames: Record<ChangeNotice['kind'], string> = {
    saved: '已保存组内变更', reverted: '已还原组内变更', published: '落盘记录', external: '外部变更',
    pending: '待同步', synced: '已同步', conflict: '冲突', 'stale-write': '过期写入',
    ready: '中间交件记录', outdated: '已过期', blocked: '受阻',
  };
  for (const event of events) {
    if (event.kind === 'external' && event.targetRev && inputRevisions.has(event.targetRev)) continue;
    const key = id('event', event.eventId, event.seq);
    const label = eventNames[event.kind];
    const batch = event.batchId && batchIds.has(event.batchId) ? batchLink(event.batchId) : undefined;
    const recorded = event.kind === 'saved' || event.kind === 'reverted' ||
      !!batch && (event.kind === 'published' || event.kind === 'ready');
    const tab = recorded ? views.record : views.change;
    const tone = event.kind === 'conflict' || event.kind === 'pending' || event.kind === 'blocked' || event.kind === 'stale-write' ? 'warning' : 'muted';
    const group = tab === views.record ? '协作记录' : event.kind === 'external' ? '真实工作树' : '协作变更';
    const changed = unique([...event.paths, ...(event.diff ? deltaPaths(event.diff) : [])]);
    add(tab, row(key, pathLabel(changed, `${label} #${event.seq}`), event.groupId || undefined, () => [
      event.summary, `Paths: ${paths(changed)}`, `From: ${event.baseRev ?? unknown} · Target: ${event.targetRev ?? unknown} · Work: ${event.workRev ?? unknown}`,
      ...(event.conflict ? conflictDetails(event.conflict) : (event.contributors ?? []).map(item => `${item.member} · ${item.executionId} · ${item.revision}`)),
    ], () => [...toGroup(event.groupId), ...(event.sourceGroup !== event.groupId ? toGroup(event.sourceGroup) : []), ...(batch ? [batch] : [])],
    { group, status: label, ref: `#${event.seq}`, tone,
      preview: () => [...(changed.length ? pathPreview(changed, label, tone) : []), line(event.summary, tone)] }));
    if (event.groupId) forGroup(event.groupId, link(tab, key, `${label} #${event.seq}`));
  }

  if (board.teamDelivery) {
    const summary = board.teamDelivery;
    const result = readTeamDelivery(db, ws.goalId, summary.opKey);
    const status = deliveryStates[summary.state];
    const tone = summary.state === 'delivered' ? 'success' : summary.state === 'no_change' ? 'muted' : 'warning';
    const counts = `实际写入 ${summary.written} · 已确认 ${summary.accepted} · 未完成 ${summary.remaining} · 冲突 ${summary.conflicts}`;
    const receipt = link(views.delivery, 'team-delivery', '团队交付回执');
    add(views.delivery, row(receipt.key, receipt.label, counts, () => [
      `Team mainline delivered from: ${summary.revision} · Operation: ${summary.opKey}`, counts,
      ...(summary.reason ? [summary.reason] : []),
      ...(result ? [
        `Written to worktree: ${paths(result.written)}`, `Accepted scope (including already matching paths): ${paths(result.accepted)}`,
        `Remaining: ${paths(result.remaining)}`, ...result.conflicts.map(conflict => `${conflict.kind} · ${paths(conflict.paths)}: ${conflict.reason}`),
      ] : ['Path details are unavailable; counts alone do not identify written files.']),
      `Read the receipt with board_query (action: delivery, teamId: ${ws.goalId}, key: ${summary.opKey}).`,
      ...(board.teamDeliveryPending ? [`Verify outstanding work: /reconcile status ${ws.goalId}`] : []),
      'Real worktree delivery does not verify or change Git.',
    ], () => [link(views.delivery, 'worktree', '真实工作树'), gitLink],
    { group: '团队交付', status, ref: summary.id, tone, preview: () => [
      line(counts, tone), ...(result ? [...pathPreview(result.written, '实际写入', 'success'), ...pathPreview(result.remaining, '尚未完成', 'warning')] : []),
    ] }));
  }
  add(views.delivery, row(gitLink.key, gitLink.label, ws.targetRef, () => delivery.detail, () => gitReport ? [reportLink(gitReport.id)] : [], {
    group: 'Git 交付', status: delivery.status, tone: gitReport?.git.state === 'blocked' ? 'warning' : 'muted',
    preview: () => [
      line(`启动分支：${ws.targetRef ?? '未记录'}`), ...(startingCommit ? [line(`起始提交：${startingCommit}`)] : []),
      ...(gitReport ? [line(`报告 #${gitReport.id}：${gitReport.summary}`),
        ...(gitReport.git.state === 'committed' ? [line(`报告的提交：${gitReport.git.commit}`)] : [])] : []),
      line('协调者汇报不等于 Conductor 核实 Git。目标完成和文件落盘是独立证据。', 'muted'),
    ],
  }));
  add(views.delivery, row('worktree', '真实工作树', ws.realRev, () => [
    `Real worktree: ${ws.root}`, `Recorded worktree input revision: ${ws.realRev ?? unknown}`,
    'This input revision does not establish the current disk contents. Read writeback receipts separately.',
  ], () => [...(board.teamDelivery ? [link(views.delivery, 'team-delivery', '团队交付回执')] : []), ...[...batchIds].map(batchLink)], {
    group: '真实工作树', status: ws.realRev ? '已记录输入' : '未确认',
    preview: () => [line(ws.realRev ? `已记录工作树输入：${ws.realRev}` : '未确认真实工作树输入。'), line('文件落盘与 Git 提交分别取证。', 'muted')],
  }));
  const pending = board.publicationPending;
  if (pending) {
    const journal = readPublicationPlan(db, ws.goalId, pending.batchId);
    const progress = journal && journal.state === pending.state && journal.expectedMain === pending.mainRev &&
      journal.sourceGroup === pending.sourceGroup ? publicationProgress(journal) : undefined;
    const status = { prepared: '已准备', applying: '写入中', recovery_required: '需恢复' }[pending.state];
    add(views.delivery, row(id('pending', pending.batchId), '未结算的工作树操作', pending.sourceGroup, () => [
      `Source group: ${pending.sourceGroup}`, `Confirmed real input: ${ws.realRev ?? unknown}`, `Recorded state: ${pending.state}`,
      ...(progress ? [progress.reason ?? 'The operation does not have a settled worktree receipt.',
        ...progress.items.flatMap(item => pathVisible(item.path) ? [`${item.path} · ${item.operation} · ${item.state}`] : [])]
        : ['Durable per-path journal is unavailable; disk outcome is unknown.']),
      pending.state === 'recovery_required' ? guidance.recoverJournal : guidance.waitWorktree,
    ], () => toGroup(pending.sourceGroup), { group: '真实工作树', status, ref: pending.batchId, tone: 'warning',
      preview: () => [
        line(progress ? '尚无已结算的落盘回执。' : '没有可用的逐路径日志，磁盘结果未知。', 'warning'),
        ...(progress ? pathPreview(progress.items.map(item => item.path), '结果待核实', 'warning') : []),
      ] }));
  }

  const supervision = board.supervision;
  const ended = supervision?.final;
  if (ended) add(views.record, row('ended', '协调已结束', ended.coordinator,
    () => [ended.summary, new Date(ended.at).toISOString(), 'Run termination does not verify delivery.'], undefined,
    { group: '执行历史', status: '已结束', preview: () => [line(ended.summary), line('结束运行不等于已交付。', 'muted')] }));
  const reports = supervision?.history.filter(report => report.id !== currentReport?.id).reverse() ?? [];
  if (currentReport) reports.unshift(currentReport);
  for (const report of reports) {
    const target = reportLink(report.id);
    const latest = report === currentReport && coordinatorActive && report.epoch === ws.runEpoch;
    // Pre-upgrade archives can retain a singleton response and review status.
    const legacy = report as ProgressReport & { status?: string; replyTo?: number };
    const feedback = Array.isArray(report.feedback) ? report.feedback : report.feedback ? [report.feedback] : [];
    const detail = () => [
      `${report.reason} · r${report.revision} · ${new Date(report.at).toISOString()}`, report.summary, ...report.evidence, `Next: ${report.next}`,
      ...(report.git ? [`Reported Git: ${report.git.state}${report.git.state === 'committed' ? ` · ${report.git.commit}` : ''} (not independently verified by Conductor)`] : []),
      ...(report.ompTasks?.map(task => `OMP at report: ${teamMemberName(task.member)} · ${ompState(task)}`) ?? []),
      ...(report.ompTasksOmitted ? [`Additional OMP tasks not shown: ${report.ompTasksOmitted}`] : []),
      ...(report.jobActivity ? [`Native jobs at report: ${jobCounts(report.jobActivity.counts)}`,
        ...report.jobActivity.items.flatMap(job => [`${job.name} · ${jobState(job)}`, ...jobDetail(job)]),
        ...(report.jobActivity.itemsOmitted ? [`Additional job records not shown: ${report.jobActivity.itemsOmitted}`] : []),
        ...(report.jobActivity.blockersOmitted ? [`Additional job blockers not shown: ${report.jobActivity.blockersOmitted}`] : [])] : []),
      ...feedback.flatMap(item => [
        `${item.decision === 'adjust' ? 'Main advice (nonblocking)' : 'Main acknowledged receipt'} · ${new Date(item.at).toISOString()}`, item.summary, ...item.evidence,
      ]),
      ...(legacy.status ? [`Pre-upgrade report status: ${legacy.status}`] : []),
      ...(legacy.replyTo ? [`Pre-upgrade response to report #${legacy.replyTo}`] : []),
    ];
    add(views.record, row(target.key, target.label, report.summary, detail, report.git && report.id === gitReport?.id ? () => [gitLink] : undefined, {
      group: '协调者汇报', status: latest ? '最新' : '历史记录', ref: teamName ?? report.coordinator, tone: latest ? 'accent' : 'muted',
      preview: () => [line(report.summary), line(`下一步：${report.next}`),
        ...feedback.map(item => line(`${item.decision === 'adjust' ? '主会话建议（不阻塞）' : '主会话确认收到'}：${item.summary}`))],
    }));
  }
  for (const item of feedback) {
    const actor = item.intent === 'direction' ? '用户要求' : '用户操作';
    const superseded = item.disposition === 'supersede';
    const state = superseded ? 'Superseded' : item.executed ? 'Effect recorded' : 'Effect not confirmed';
    const status = superseded ? '已被替代' : item.executed ? '已记录效果' : '效果待确认';
    add(views.record, row(id('feedback', item.feedbackId), `${actor} #${item.feedbackId}`, item.text, () => [
      `Intent: ${item.intent} · Delivery to coordinator: ${item.delivered ? 'Recorded' : 'Not confirmed'}`,
      `State: ${state} · Replies recorded: ${item.replies.length}`, `Reply confirming observed effect: ${item.replied ? 'Yes' : 'No'}`,
    ], source?.feedbackId === item.feedbackId ? () => [goalLink] : undefined, {
      group: '用户要求', status, tone: item.executed && !superseded ? 'success' : 'muted',
      preview: () => [line(item.text), line(item.delivered ? '已记录送达协调者。' : '未确认已送达协调者。', 'muted')],
    }));
  }

  const sectionOrder = [
    [views.task, ['工单', '实际执行', '小组']],
    [views.change, ['分支冲突', '虚拟分支', '真实工作树', '组内草稿', '协作变更', '历史与待核实文件']],
    [views.delivery, ['团队交付', '交件批次', '检查证据', 'Git 交付', '真实工作树']],
    [views.record, ['协调者汇报', '用户要求', '执行历史', '目标与条件', '原生任务', '诊断', '协作记录']],
  ] as const;
  for (const [tab, sections] of sectionOrder) {
    const rank = new Map<string, number>(sections.map((name, index) => [name, index]));
    pages[tab]!.rows.sort((a, b) => (rank.get(a.group ?? '') ?? rank.size) - (rank.get(b.group ?? '') ?? rank.size));
  }
  return (tab: number) => pages[tab];
}
