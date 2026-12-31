import type { Database } from 'bun:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { checkPath, isWorktreeInternal } from '../baseline/baseline-git.ts';
import { collaborationPage, type ChangeNotice, type FileConflict } from '../collaboration/collaboration.ts';
import type { FileDelta, Fragment, Span } from '../collaboration/contribution-replay.ts';
import { publicRequiredChecks } from '../collaboration/submission-check.ts';
import { preparationOwnerState, projectPreparations, type PreparationOwnerState, type PreparationProjection, type PreparationView } from '../host/preparations.ts';
import { attemptSuperseded, feedbackStatus } from '../planning/control.ts';
import type { Assignment, Board, RecordEntry, Report } from '../planning/model.ts';
import { effectiveGoal, executionMemberName, executionStatus, executions, teamMemberName } from '../planning/plan.ts';
import { publicPlans, type PublicTeamPlan } from '../planning/team-todo.ts';
import type { LegacyInputBoard } from '../publication/legacy-input.ts';
import { readTeamDelivery } from '../publication/team-delivery.ts';
import { isUnsealedSubmission, publicationProgress, readPublicationPlan, sealedSourceIds, type Publication, type PublicationPlan } from '../publication/publication-state.ts';
import { firstInputHistoryFormat } from '../storage/control-db.ts';
import { externalRealInputs, realInputCount } from '../storage/input-history.ts';
import { teamNameOf } from '../storage/workspace-store.ts';
import { latestGitReport, type OmpTaskActivity, type ProgressReport } from '../supervision/reports.ts';
import type { DirectoryMember, DirectoryTeam } from '../tools/directory.ts';
import type { PanelTarget, PanelTeam, PastDispatch } from './panel-dispatch.ts';
import { localDiagnostics } from '../tools/recovery.ts';
import { ContributionError, fragmentHistory, readLedger, unfinished, type LedgerTransaction } from '../workspace/checkpoints.ts';
import { nativeWorkspaceGroup, stoppedWorkspaceTail } from '../workspace/workspace.ts';
import { clean } from './text.ts';
import type { PanelLine, PanelLink, PanelPage, PanelRow, Tone } from './types.ts';

export const sharedPanelTabs = ['成员', '任务', '变更', '交付', '记录'] as const;
const views = { member: 0, task: 1, change: 2, delivery: 3, record: 4 } as const;
const unknown = '未记录';
const list = (values: readonly string[] | undefined, empty = unknown) => values?.length ? values.join('、') : empty;
const id = (...parts: (string | number)[]) => JSON.stringify(parts);
const unique = <T>(values: Iterable<T>) => [...new Set(values)];
const link = (tab: number, key: string, label: string): PanelLink => ({ tab, key, label });
const groupLink = (key: string, name = key) => link(views.task, id('group', key), `小组 · ${name}`);
const ticketLink = (key: string, title = key) => link(views.task, id('ticket', key), `工单 · ${title}`);
const executionLink = (key: string, name = key) => link(views.task, id('execution', key), `实际执行 · ${name}`);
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

export function createProjectPanelData(teams: PanelTeam[], open: (target: PanelTarget) => void, starting: boolean, previous?: PanelTarget) {
  const rows = teams.map(team => {
    const { teamId, teamName, goal, updatedAt, runEpoch, closed, controlMode, coordinatorLaunch, executions,
      totalExecutions, progress, branchConflicts, mainRev, delivery, reportedGit, recovery } = team;
    const label = teamName ?? teamId;
    const status = team.historical ? `历史 #${runEpoch}` : closed ? '已归档' : controlMode === 'paused' ? '已暂停' : controlMode === 'stopping' ? '正在停止'
      : controlMode === 'stopped' ? '已停止' : coordinatorLaunch ? launchStates[coordinatorLaunch.phase] : '未确认在线';
    const blocked = executions.filter(execution => execution.status === 'blocked');
    const blockedText = blocked.length ? `受阻：${list(blocked.map(execution => execution.name))}` : undefined;
    const conflictText = branchConflicts.length ? `分支冲突：${branchConflicts.length} 项` : undefined;
    const recoveryCommand = `/reconcile status ${teamName ?? ''}`.trimEnd();
    return {
      ...row(id(teamId, runEpoch), label, goal, () => [
        `当前目标：${goal}`,
        `工作区 ID：${teamId} · 轮次 ${runEpoch}`, `最近活动：${updatedAt === undefined ? '未记录' : new Date(updatedAt).toISOString()}`,
        `状态：${status}`, ...(team.historical ? ['历史派工 · 只读'] : !team.owned ? ['只读记录；当前会话未核实此团队的实时作业。'] : []),
        ...(coordinatorLaunch ? [`协调者启动状态：${launchStates[coordinatorLaunch.phase]}`] : []),
        ...(coordinatorLaunch?.failure ? [`启动失败：${coordinatorLaunch.failure}`] : []),
        ...(progress ? [`报告 #${progress.reportId}：${progress.summary}`, `下一步：${progress.next}`] : []),
        ...(blockedText ? [blockedText] : []),
        `实际执行：${totalExecutions} 项`, ...executions.map(execution => `${execution.name} · ${nativeState(execution.status)}`),
        ...branchConflicts.map(conflict => `${conflict.scope === 'draft' ? '草稿' : '团队主线'}冲突 · ${conflictKind(conflict.kind)} · ${paths(conflict.paths)}`),
        ...(mainRev ? [`虚拟主线：${mainRev}`] : []),
        ...(delivery ? [`${deliveryStates[delivery.state]} · 实际写入 ${delivery.written} 路径 · 未完成 ${delivery.remaining} 路径`] : []),
        ...(reportedGit ? [`协调者报告 Git ${gitStates[reportedGit.state]}${reportedGit.state === 'committed' ? ` · ${reportedGit.commit}` : ''}（未独立核验）`] : []),
        ...(recovery ? ['有未结恢复或落盘记录。'] : []),
        ...(team.historical ? [] : [`核对恢复：${recoveryCommand}`,
          ...(teamName ? [`确认可恢复后，用 ${teamName} 继续；省略名称或使用新名称另建团队。`] : []),
          '列出或预览清理：/workspace；退出不会删除工作区。']),
      ], undefined, {
        status, preferred: teamId === previous?.teamId && runEpoch === previous.runEpoch,
        tone: blocked.length || branchConflicts.length || coordinatorLaunch?.failure || recovery ? 'warning' : 'muted',
        preview: () => [line(goal), ...(progress ? [line(`报告 #${progress.reportId}：${progress.summary}`)] : []),
          ...(coordinatorLaunch?.failure ? [line(coordinatorLaunch.failure, 'warning')] : []),
          ...(blockedText ? [line(blockedText, 'warning')] : []), ...(conflictText ? [line(conflictText, 'warning')] : []),
          ...(recovery ? [line(`需核对：${recoveryCommand}`, 'warning')] : [])],
      }),
      open: () => open({ teamId, runEpoch }),
    };
  });
  const page: PanelPage = { rows, empty: starting ? '正在准备团队工作区。' : '暂无团队。运行 /workspace 管理工作区。' };
  return { data: () => page, members: [], goal: '',
    state: { text: rows.length ? `${rows.length} 个团队` : starting ? '启动中' : '暂无团队', tone: 'muted' as const } };
}
const stateNames = {
  pending: '待处理', ready: '待执行', running: '执行中', in_progress: '执行中', blocked: '受阻', submitted: '已交件',
  rework: '待返工', done: '已完成', completed: '已完成', cancelled: '已取消', reserved: '已预留', starting: '启动中',
  accepted: '原生任务已接收', unknown: '待核实', stale: '已过期', active: '执行中', draining: '收尾中',
  sealed: '已封存', released: '已结束', interrupted: '已中断', submit: '已提交报告', abandoned: '已放弃',
} as const;
const stateTone = (state?: keyof typeof stateNames): Tone => {
  switch (state) {
    case 'running': case 'active': case 'in_progress': return 'accent';
    case 'blocked': case 'stale': case 'unknown': case 'rework': return 'warning';
    case 'done': case 'completed': case 'submitted': case 'submit': return 'success';
    default: return 'muted';
  }
};
const stateName = (state?: keyof typeof stateNames) => state && stateNames[state] || unknown;

const nativeStates: Readonly<Partial<Record<string, string>>> = {
  ...stateNames, paused: '已暂停', stopping: '正在停止', stopped: '已停止', closed: '已归档',
  preparing: launchStates.preparing, cleaning: launchStates.cleaning, settled: launchStates.settled,
  offline: '离线', idle: '空闲', parked: '暂驻', queued: '排队中', failed: '失败',
};
const nativeState = (status: string) => Object.hasOwn(nativeStates, status) ? nativeStates[status]! : '状态待核实';
const directoryState = (status: string, lead = false) => lead && status === 'ready' ? launchStates.ready
  : lead && status === 'running' ? '协调中' : nativeState(status);
const roleName = (role: string) => role === 'coordinator' ? '协调者'
  : role === 'expert' ? '专家' : role === 'task' ? '临时专家' : role;
const contact = (address?: string) => address ? `地址：${address}` : '联系：未确认可联系';
const titleLine = (text?: string) => text?.split(/\r?\n/, 1)[0]?.trim() || undefined;

function directoryOnlyRow(member: DirectoryMember): PanelRow {
  const status = directoryState(member.status);
  const role = `角色：${roleName(member.role)}`;
  return row(id('directory-member', member.member), member.member, titleLine(member.task) ?? roleName(member.role), () => [
    role, `状态：${status}`, ...(member.task ? [`任务：${member.task}`] : []), contact(member.address),
    '通讯录中有此成员，尚未关联执行记录。',
  ], undefined, {
    group: '其他专家', status, tone: stateTone(member.status as keyof typeof stateNames),
    preview: () => [...(member.task ? [line(`任务：${member.task}`)] : []), line(role), line(contact(member.address), 'muted')],
  });
}

function pathVisible(path: string) {
  if (isWorktreeInternal(path)) return false;
  try { checkPath(path); return true; } catch { return false; }
}
const paths = (values?: readonly string[]) => list(values?.filter(pathVisible), values?.length ? '没有可显示的路径' : '未记录文件路径');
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
  return plans.flatMap(plan => [
    '',
    `${plan.historical ? '历史计划' : '执行计划'} r${plan.revision} · 轮次 ${plan.runEpoch || unknown}${plan.legacy ? ' · 升级前记录' : ''}`,
    ...plan.list.flatMap(phase => [phase.phase, ...phase.items.map(item =>
      `  ${item.status === 'abandoned' ? '已放弃' : stateName(item.status)}：${item.task}${item.reason ? ` · ${item.reason}` : ''}`)]),
  ]);
}

function currentPlanStep(plans: readonly PublicTeamPlan[]) {
  for (const plan of plans) {
    if (plan.historical) continue;
    for (const phase of plan.list) {
      const step = phase.items.find(item => item.status === 'in_progress' || item.status === 'blocked');
      if (step) return step;
    }
  }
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
      ...plan.list.flatMap((phase): PanelLine[] => [
        line(phase.phase, 'accent'),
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
  if (attempt.sid) return '专家已接入。';
  return attempt.nativeJob ? '原生任务已接收，尚未确认专家接入。' : '尚未确认专家接入。';
}

function goalPin(revision?: number) {
  return revision === undefined ? unknown : revision === 0 ? '启动时（未定版）' : `r${revision}`;
}

const superseded = '此记录不适用于当前目标条件。';
const goalSources = { startup: 'Main 启动派工', feedback: '用户反馈', legacy: '旧版记录' } as const;
const roleSources: Readonly<Partial<Record<string, string>>> = { user: '用户配置', project: '项目配置', builtin: '内置', bundled: '内置' };

function attemptDetails(attempt: Assignment, stale: boolean) {
  const source = attempt.roleSource;
  const origin = source?.kind === 'agent' ? `OMP 角色 · ${source.name}` :
    source?.kind === 'task' ? '临时专家' : unknown;
  return [
    `来源：${origin}${source?.source ? ` · ${roleSources[source.source] ?? source.source}` : ''}`,
    `执行目标：${goalPin(attempt.goalRevision)}`,
    ...conditionPins(attempt.conditionRevisions),
    ...(stale ? [superseded] : []),
    ...(source?.digest ? [`角色定义摘要：${source.digest}`] : []),
  ];
}

function conditionPins(pins?: Record<string, number>) {
  if (!pins) return [];
  return [`条件版本：${list(Object.entries(pins).map(([key, rev]) => `${key} r${rev}`), '无适用条件')}`];
}

function ompState(task: Pick<OmpTaskActivity, 'status' | 'currentTool' | 'toolCount'>, recorded = false) {
  return `${nativeState(task.status)}${task.currentTool ? ` · ${recorded ? '当时工具' : '当前工具'} ${task.currentTool}` : ''}` +
    `${task.toolCount === undefined ? '' : ` · ${task.toolCount} 次工具调用`}`;
}

function jobState(job: PreparationView) {
  if (job.needsVerification) return '待核实';
  if (job.phase === 'settled') return job.admittedAt === undefined ? '已结束，未接入' : '已结束';
  // Archived snapshots may predate the projected cancelPending field.
  if (job.cancelPending ?? (job.cancelRequestedAt !== undefined && (job.cancelledJob ?? job.native)?.endTime === undefined &&
      job.outstanding.includes('native-job'))) return '已请求取消，等待确认';
  if (job.phase === 'cleaning') return '清理中，尚未确认资源释放';
  if (job.phase === 'admitted') return '已接入';
  return job.phase === 'preparing' ? '准备中，尚未接入' : '已请求，尚未核实原生任务是否接收';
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

const stages: Readonly<Partial<Record<string, string>>> = {
  'awaiting-native': '等待原生任务', queued: '排队中', 'awaiting-child': '等待子会话',
  'provider-startup': '启动工作区', 'checking-provider': '核对工作区服务', 'verifying-view': '核对挂载视图',
  reserved: '已预留恢复', opening: '打开小组工作区', opened: '已打开小组工作区',
  building_tree: '构建文件树', installing: '安装文件树', verifying_mapping: '核对映射',
  verifying_objects: '核对存储对象', verifying_content: '核对内容', recapturing: '重新采集',
  confirming: '确认恢复结果', confirmed: '已确认', releasing: '释放资源', released: '已释放',
  inactive: '未启用', protected: '恢复保护中', sync_pending: '待同步', checkpoint_recorded: '已记录检查点',
  no_checkpoint_recorded: '未记录检查点', epoch_recovery: '恢复上轮运行', archived: '已归档',
  coordinator_unassigned: '尚未登记协调者', owner_recorded: '已登记所有者', scanning: '扫描工作树',
  checking: '核对状态', 'closing-provider': '关闭工作区服务', 'clearing-provider': '清理工作区服务记录',
  running: '执行中', held: '保留中', terminal: '作业已结束', settled: '已结清', abandoned: '已放弃',
  blocked: '受阻', admitted: '已接入', stopping: '正在停止', draining: '等待资源释放',
};
function stageName(stage: string) {
  const phase = stage.startsWith('restore:') ? stage.slice('restore:'.length) : stage;
  return Object.hasOwn(stages, phase) ? stages[phase]! : '查看诊断记录';
}
const holds = {
  registration: '登记', 'native-job': '原生任务', waiter: '等待中的请求', 'provider-startup': '工作区启动',
  'group-restore': '小组恢复', 'view-status': '视图核对', child: '子会话', checkpoint: '检查点',
  'writable-handles': '可写句柄', 'transferred-jobs': '已移交的作业',
} satisfies Record<PreparationView['outstanding'][number], string>;
const diagnosticMessages: Readonly<Partial<Record<string, string>>> = {
  'Inspect /reconcile status to verify the original owner and outstanding resources.': '运行 /reconcile status 核对原所有者与未释放资源。',
  'Wait for the exact native job to confirm its terminal result.': '等待对应的原生任务确认结束结果。',
  'No preparation work remains.': '准备工作已全部结束。',
  'Inspect /reconcile status for the outstanding checkpoint protection.': '运行 /reconcile status 核对未结的检查点保护。',
  'Wait for the remaining resources to drain.': '等待剩余资源释放。',
  'Inspect the exact native job and execution for progress.': '核对对应的原生任务和执行进度。',
  'Inspect the original job or cancel it as its owner.': '核对原任务；只有其所有者可以请求取消。',
  'Inspect the original task call; do not dispatch it again while its result is unknown.': '核对原任务请求；结果未知时不要再次派发。',
  'Inspect this original request in board_query or /reconcile status. Its owner may cancel the native job; do not reissue it.':
    '用 board_query 或 /reconcile status 核对原请求；所有者可取消原生任务，不要重复派发。',
  'Recheck board_query({action:"diagnostics"}) when the recorded state changes.': '记录发生变化后，用 board_query 的 diagnostics 查询重新核对。',
  'Ask Main to check board_query({action:"recovery"}); do not clear the protection or retry blindly.':
    '请主会话用 board_query 的 recovery 查询核对；不要解除保护或盲目重试。',
  'Use the recorded checkpoint and execution evidence; no native status was sampled here.': '查看已记录的检查点和执行证据；这里没有采样原生状态。',
  'Inspect the recorded read-only evidence for this archived goal.': '查看此归档目标保留的只读证据。',
  'Epoch recovery protection is retained.': '仍保留上轮运行的恢复保护。',
  'Native job and resource settlement need verification.': '原生任务和资源结算均需核实。',
  'The persisted checkpoint or operation ledger could not be verified.': '无法核实已保存的检查点或操作记录。',
  'The native restore effect is unknown.': '原生恢复的实际结果未知。',
  'Restore stopped before a native effect was issued.': '恢复在触发原生操作前停止。',
  'Unattributed draft changes are retained.': '保留了归属未确认的草稿变更。',
  'The original delivery is still applying or awaits stopped-epoch recovery.': '原交付仍在写入，或等待上一轮结束后的恢复。',
};
function diagnosticText(text: string) {
  if (Object.hasOwn(diagnosticMessages, text)) return diagnosticMessages[text]!;
  const timeout = /^No verified preparation progress for 30 seconds \(([^)]+)\)\.$/.exec(text);
  return timeout ? `30 秒内未核实到准备进展（${stageName(timeout[1]!)}）。` : text;
}

function jobDetail(job: PreparationView, group?: string) {
  const { native, cancelledJob, blocker, lastFailure, next } = job;
  const waiting = !job.needsVerification && job.cancelRequestedAt === undefined &&
    (job.phase === 'preparing' || job.phase === 'requested');
  const priorTimeout = !waiting && job.events?.findLast(event => event.kind === 'blocked');
  const jobRef = ({ id, generation, ownerId }: NonNullable<PreparationView['native']>) => `${id} · 第 ${generation} 代 · 所有者 ${teamMemberName(ownerId)}`;
  return [
    `状态：${jobState(job)}`, `阶段：${stageName(job.stage)}`,
    ...(group || job.group ? [`小组：${group ?? job.group}`] : []),
    ...(blocker ? [`原因：${diagnosticText(blocker.reason)}`] : []), `下一步：${diagnosticText(next)}`,
    `最近进展：${new Date(job.progressAt).toISOString()}`,
    ...(waiting ? [`已记录等待：${typeof job.waitMs === 'number' ? `${Math.floor(job.waitMs / 1000)} 秒` : unknown}`] : []),
    ...(job.outstanding.length ? [`未结资源：${list(job.outstanding.map(hold => holds[hold]))}`] : []),
    ...(cancelledJob ? [`取消对象状态：${nativeState(cancelledJob.status)}`] : []),
    ...(native ? [`${cancelledJob ? '原作业状态' : '观测状态'}：${nativeState(native.status)}`] : ['原生任务是否接收：未核实']),
    ...(lastFailure ? [`此前失败：${diagnosticText(lastFailure.reason)}`] : []),
    ...(priorTimeout ? [`此前准备超时：${new Date(priorTimeout.at).toISOString()}`] : []),
    '', '诊断索引', `轮次 ${job.runEpoch} · 请求编号 ${job.callId}`,
    ...(cancelledJob ? [`取消对象：${jobRef(cancelledJob)}`] : []),
    ...(native ? [`${cancelledJob ? '原始原生作业' : '原生作业'}：${jobRef(native)}`] : []),
    ...(job.executionId && job.attemptId ? [`执行编号：${job.executionId} · 尝试编号：${job.attemptId}`] : []),
  ];
}

const conflictKinds = {
  identity: '文件身份不一致', 'delete-modify': '删除与修改冲突', move: '移动路径冲突', occupied: '目标已占用',
  structure: '目录结构冲突', overlap: '编辑范围重叠', binary: '二进制内容冲突', ambiguous: '归属不明确',
  budget: '超出比较上限', authority: '授权不符', replay: '无法重放',
} satisfies Record<FileConflict['kind'], string>;
const conflictKind = (kind: string) => Object.hasOwn(conflictKinds, kind) ? conflictKinds[kind as FileConflict['kind']] : '类型待核实';
const conflictOperations = { save: '保存', publication: '落盘', sync: '同步' } as const;
const fragmentStates = { eligible: '草稿', generated: '生成的草稿', failed: '操作失败', unauthorized: '未获授权', unknown: '待核实' } as const;
const diskOperations = { create: '新建', replace: '替换', delete: '删除' } as const;
const diskItemStates: Readonly<Record<string, string>> = {
  applied: '已写入', not_started: '未开始', 'not-started': '未开始', external: '外部变更', unknown: '结果未知', receipted: '已记录回执',
};
const sides = { ours: '本地', theirs: '目标', draft: '草稿', published: '已落盘', recovered: '恢复记录' } as const;

function span({ start, end, outputStart, outputEnd }: Span) { return `[${start}, ${end}) → [${outputStart}, ${outputEnd})`; }
function conflictDetails(conflict: FileConflict, groupNames: ReadonlyMap<string, string>) {
  const ref = (file: FileConflict['baseRef']) => file === undefined ? unknown : file === null ? '文件不存在' :
    pathVisible(file.path) ? `${file.path} · ${file.revision ? `文件 r${file.revision}` : '仅有元数据'}` : '路径不显示';
  const scope = conflict.relation === 'within-group' ? '组内' : conflict.relation === 'cross-group' ? '跨组' : undefined;
  const authors = conflict.contributors.map(c => `${sides[c.side ?? c.origin]}作者：${c.member} · ${groupNames.get(c.groupId) ?? c.groupId} · ` +
    `${c.origin === 'draft' ? `草稿 r${c.fragmentRevision}，保存 #${c.seq}` : c.revision} · 执行编号 ${c.executionId}` +
    (c.paths?.length ? ` · ${paths(c.paths)}` : ''));
  return [`${conflictOperations[conflict.operation]}冲突 · ${conflictKind(conflict.kind)}：${conflict.reason}`, `路径：${paths(conflict.paths)}`,
    ...(scope ? [`涉及范围：${scope}`] : []),
    ...(conflict.realInput ? [
      `已安装基线：${conflict.baseRev} · 共享目标：${conflict.targetRev}`,
      `真实输入：${conflict.realInput.previousRev} → ${conflict.realInput.revision}`,
      `比较基线：${ref(conflict.baseRef)}`, `本地工作 r${conflict.workRev}：${ref(conflict.oursRef)}`,
      `比较目标：${ref(conflict.theirsRef)}`,
    ] : [
      `基线（${conflict.baseRev}）：${ref(conflict.baseRef)}`, `本地工作 r${conflict.workRev}：${ref(conflict.oursRef)}`,
      `${conflict.operation === 'save' ? '已安装视图中的当前文件' : '目标'}（${conflict.targetRev}）：${ref(conflict.theirsRef)}`,
    ]),
    ...(conflict.coordinates?.flatMap(item => [...(item.ours ? [`本地字节范围：${span(item.ours)}`] : []),
      ...(item.theirs ? [`目标字节范围：${span(item.theirs)}`] : [])]) ?? []),
    ...(conflict.external ? [`已核实外部输入${conflict.externalRevisions?.length ? `：${list(conflict.externalRevisions)}` : ''}`] : []),
    ...authors,
    ...(!conflict.external && !conflict.contributors.some(source => source.side === 'theirs') ? ['目标版本作者未核实。'] : []),
    '这是冲突发生时的技术证据。重试前请核对当前文件和版本。'];
}

function attribution(fragment: Fragment) {
  // Retained ledger wire IDs identify executions, not business records.
  return `作者：${fragment.member ? teamMemberName(fragment.member) : '归属未确认'} · 草稿 r${fragment.revision} · 执行编号 ${fragment.ticketId ?? unknown} · 草稿编号 ${fragment.id}`;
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

const gitStates = { committed: '已提交', no_change: '无变更', not_committed: '未提交', blocked: '受阻' } as const;
const gitCaveat = 'Conductor 未独立核验 Git；目标完成、文件落盘和 Git 提交分别取证。';
const reportReasons = { manual: '主动汇报', interval: '定期汇报', blocker: '阻塞汇报', milestone: '里程碑汇报' } as const;
const reportAdvice = (decision: string) => decision === 'adjust' ? '主会话建议（不阻塞）' : '主会话确认收到';

/** A coordinator's report or an archived receipt, not a fresh read of Git. */
export function sharedDelivery(board: Board, startingCommit?: string) {
  const report = latestGitReport(board);
  const archive = board.closed ? board.delivery : undefined;
  const reported = { committed: '已报告提交', no_change: '已报告无变更', not_committed: '报告未提交', blocked: '报告受阻' };
  const archived = { committed: '历史提交', no_change: '历史无变更', not_committed: '历史未提交', pending: '未报告' };
  const status = report ? reported[report.git.state] : archive ? archived[archive.state] : '未报告';
  const state = report ? `协调者报告${gitStates[report.git.state]}` : archive ? archived[archive.state] : '尚未报告 Git 结果';
  return { state, status, detail: [
    `Git 状态：${state}`, `启动分支：${board.workspace?.targetRef ?? unknown}`, `起始提交：${startingCommit ?? unknown}`,
    ...(report ? [
      '', `协调者报告 #${report.id} · ${teamMemberName(report.coordinator)}${report.goalRevision === undefined ? '' : ` · 目标 r${report.goalRevision}`}`,
      ...(report.goalRevision !== undefined && report.goalRevision !== board.goalPlan?.revision ? ['这份报告对应较早的目标版本。'] : []),
      ...(report.epoch !== board.workspace?.runEpoch ? ['这份报告来自较早的运行轮次。'] : []),
      ...(report.git.state === 'committed' ? [`报告的提交：${report.git.commit}`] : []),
      report.summary, ...report.evidence, `下一步：${report.next}`] : []),
    ...(archive?.state === 'committed' || archive?.state === 'no_change' ?
      [`历史提交：${archive.commit}`, `历史父提交：${archive.parent}`, `历史 Git 树：${archive.tree}`] : []),
    gitCaveat,
  ] };
}

export type PanelReportReader = (executionId: string, attemptId: string, digest: string, batchId?: string) => Report | undefined;

function handoffDetails(preview: Report, full?: Report | null): string[] {
  const report = full ?? preview;
  const label = !full && preview.detail
    ? [full === null ? '交件报告原文不可用，以下为保留的摘要。' : '以下为交件报告摘要，展开详情查看完整证据。',
      '可在 board 找到对应的 reportDetail，再交给 board_query 读取保留的原文。']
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
    const detail = [`路径：${paths(changed)}`, `真实工作树版本：${input.previousRev} → ${input.revision}`];
    rows.push(row(id('external', input.revision), pathLabel(changed, '外部文件变更'), '外部工作树输入', () => detail, undefined,
      { group: '真实工作树', status: '外部变更', tone: 'accent',
        preview: () => [section('外部文件变更'), ...pathPreview(changed, '外部变更', 'accent')] }));
  }
  if (previous && !rows.length) return { format, count, rows: previous.rows };
  return { format, count, rows: previous ? rows.concat(previous.rows) : rows };
}

export function createSharedPanelData(board: Board, db?: Database, startingCommit?: string, ompTasks?: readonly OmpTaskActivity[],
  owner: PreparationOwnerState = preparationOwnerState(board), realInputEvidence?: PanelInputs, readReport?: PanelReportReader,
  reportIssueAvailable?: boolean, directory?: DirectoryTeam, past?: PastDispatch) {
  const pages: PanelPage[] = sharedPanelTabs.map(name => ({ rows: [], empty: `暂无${name === '成员' ? '成员信息' : `${name}记录`}。` }));
  const add = (tab: number, item: PanelRow) => pages[tab]!.rows.push(item);
  const ws = board.workspace;
  if (!ws || !db) {
    add(views.member, row('uninitialized', '暂无团队目标', undefined, () => ['请在主会话启动团队目标。'], undefined,
      { preview: () => [line('请在主会话启动团队目标。', 'muted')] }));
    return (tab: number) => pages[tab];
  }
  const currentDirectory = directory?.teamId === ws.goalId ? directory : undefined;
  const directoryExperts = new Map(currentDirectory?.experts.map(member => [member.member, member]));
  const membersWithAttempts = new Set<string>();
  const records = board.tickets;
  const jobActivity = projectPreparations(board, owner);
  const coordinatorActive = !board.closed && owner === 'active';
  const jobsByGroup = Map.groupBy(jobActivity.items, job => job.group);
  const actual = executions(board);
  const groups = board.groups ?? [];
  const groupNames = new Map((past?.snapshot?.groups ?? groups).map(group => [group.groupId, group.name]));
  const actualById = new Map(actual.map(execution => [execution.id, execution]));
  const executionsByGroup = Map.groupBy(actual, execution => execution.groupId);
  const recordsById = new Map(records.map(record => [record.id, record]));
  const groupName = (key?: string) => key && groupNames.get(key);
  const plans = publicPlans(board);
  const plansByAttempt = Map.groupBy(plans, plan => id(plan.executionId ?? plan.ticket ?? '', plan.runEpoch, plan.attemptId ?? ''));
  const observed = Map.groupBy(ompTasks ?? [], task => id(task.executionId, task.attemptId));
  const planLinks = new Map<string, PanelLink>();
  const batches = board.sealedBatches ?? [];
  const batchNames = new Map<string, string>();
  for (const batch of board.publications ?? []) {
    if (batch.diskReceipts?.length) batchNames.set(batch.batchId, pathLabel(batch.paths, groupName(batch.sourceGroup) ?? '历史工作树'));
  }
  for (const batch of batches) {
    batchNames.set(batch.batchId, pathLabel(batch.paths, groupName(batch.sourceGroup) ?? '历史交件'));
  }
  const batchLink = (key: string) => link(views.delivery, id('batch', key), `交件批次 · ${batchNames.get(key) ?? '历史记录'}`);
  const groupLinks = new Map<string, PanelLink[]>();
  const forGroup = (group: string, target: PanelLink) => {
    const links = groupLinks.get(group);
    if (links) links.push(target);
    else groupLinks.set(group, [target]);
  };
  const toGroup = (group?: string) => group && groupNames.has(group) ? [groupLink(group, groupName(group))] : [];
  const toExecution = (key?: string | null) => {
    const execution = key && actualById.get(key);
    return execution ? [executionLink(execution.id, executionMemberName(execution))] : [];
  };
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
  const branchFiles = new Map<string, { paths: readonly string[]; status: string; target: PanelLink }>();
  // The saved receipt names the paths changed at this head, not unsaved files or this attempt's own edits.
  const savedPaths = db.query("SELECT 1 FROM sqlite_schema WHERE name='workspace_branch_operations'").get()
    ? db.query<{ paths: string }, [string, string, string]>(`
        SELECT result -> 'paths' AS paths FROM workspace_branch_operations
        WHERE goal_id=? AND group_id=? AND kind='save' AND result ->> 'state'='saved' AND result ->> 'head'=?
        LIMIT 1`) : undefined;
  const staleAttempts = new Set<string>();
  const delivery = sharedDelivery(board, startingCommit);
  const gitReport = latestGitReport(board);
  const goal = board.goalPlan;
  const completion = board.goalCompletions?.find(item => item.revision === goal?.revision);
  const goalStatus = !goal ? '未定版' : completion ? '已完成' : '未标记完成';
  const goalVersions = board.goalHistory ?? [];
  const { text: effectiveText, source, userConditions } = effectiveGoal(board);
  const feedback = feedbackStatus(board);
  const goalLink = link(views.record, 'goal', '当前目标');
  const teamName = teamNameOf(board);
  const reconcile = `/reconcile status ${teamName ?? ''}`.trimEnd();
  const launch = ws.coordinatorLaunch;
  if (ws.nativeScope || launch) {
    const recovery = !!(ws.recovery || board.publicationPending || board.teamDeliveryPending);
    add(views.record, row('workspace-management', '工作区与恢复', teamName, () => [
      ...(recovery ? ['有未结的恢复或工作树交付记录。'] : []),
      ...(launch ? [`协调者启动：${launchStates[launch.phase]}`, ...(launch.failure ? [`启动失败：${launch.failure}`] : [])] : []),
      `核对恢复：${reconcile}`,
      ...(teamName ? [`确认旧作业停止后，可用 ${teamName} 恢复。`] : []),
      '用 /workspace 列出工作区或预览清理。退出会保留工作区；/collect-team 只回收不再被引用的对象。',
      '', `工作区编号：${ws.goalId} · 轮次 ${ws.runEpoch}`,
    ], undefined, { group: '诊断', status: recovery ? '需核对恢复' : '只读',
      tone: recovery || launch?.failure ? 'warning' : 'muted',
      preview: () => [line(`恢复状态：${reconcile}`), line('清理预览：/workspace')] }));
  }
  add(views.record, row(goalLink.key, goalLink.label, effectiveText, () => [
    effectiveText,
    `目标状态：${goalStatus}`, ...(completion ? [`完成时间：${new Date(completion.completedAt).toISOString()}`] : []),
    ...(source && !past?.missingBrief ? [`目标来源：${goalSources[source.kind]}${source.feedbackId === undefined ? '' : ` #${source.feedbackId}`}`,
      ...(source.kind !== 'startup' && source.text !== effectiveText ? [`来源原文：${source.text}`] : [])] : []),
    `用户限制：${list(userConditions.constraints)}`, `不包含：${list(userConditions.exclusions)}`,
    ...(userConditions.conditions?.map(condition => `条件 ${condition.id} r${condition.revision} · ${list(condition.memberNames, '全体成员')}：${condition.text}`) ?? []),
    `工单 ${records.length} 项 · 实际执行 ${actual.length} 项`, `Git：${delivery.state}`,
    ...(board.goal !== effectiveText ? [`本轮派工：${board.goal}`] : []),
    ...(board.projectGoal && board.projectGoal !== board.goal ? [`本轮简报：${board.projectGoal}`] : []),
    ...goalVersions.toReversed().filter(version => version.goalPlan.revision !== goal?.revision).flatMap(({ goalPlan, source }) => [
      `历史目标 r${goalPlan.revision} · ${goalSources[source.kind]}${source.feedbackId === undefined ? '' : ` #${source.feedbackId}`}：${goalPlan.text}`,
      ...(source.kind === 'feedback' && source.text !== goalPlan.text ? [`反馈原文：${source.text}`] : []),
    ]),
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
      `轮次 ${diagnostic.runEpoch} · 阶段：${stageName(diagnostic.stage)}`,
      `最近进展：${diagnostic.lastProgressAt === null ? unknown : new Date(diagnostic.lastProgressAt).toISOString()}`,
      ...(diagnostic.blocker ? [`阻塞原因：${diagnosticText(diagnostic.blocker.reason)}`] : []),
      `下一步：${diagnosticText(diagnostic.nextStep)}`,
      `本地证据：${diagnostic.evidence.path}`,
      diagnostic.reportIssue.available ? '未发送问题报告。' : '此会话未启用问题上报，未发送报告。',
      ...(diagnostic.blocker ? [`诊断代码：${diagnostic.blocker.category}`] : []),
      ...diagnostic.groups.map(group => `${groupName(group.groupId) ?? group.groupId} · 挂载第 ${group.mountGeneration} 代 · ${stageName(group.stage)}`),
    ], undefined, { group: '诊断', status: diagnostic.blocker ? '受阻' : '已记录', tone: diagnostic.blocker ? 'warning' : 'muted',
      preview: () => [line(`本地证据：${diagnostic.evidence.path}`), ...(diagnostic.blocker ? [line(diagnosticText(diagnostic.blocker.reason), 'warning')] : [])] }));
  }

  if (jobActivity.items.length) {
    const { items, counts, blockers } = jobActivity;
    add(views.record, row('jobs', '原生任务', jobSummary(counts), () => [
      jobSummary(counts), '接入不代表持续执行；取消请求或原生结果也不能证明资源已经释放。',
      ...(blockers.length ? ['仍有待处理的任务，可查看对应任务的原因和下一步。'] : []),
    ], () => blockers.map(job => jobLink(job.id, job.name)), { group: '原生任务', status: blockers.length ? '待处理' : undefined,
      tone: blockers.length ? 'warning' : 'muted', preview: () => [line(jobSummary(counts)), line('接入、取消请求或原生结果均不代表资源已释放。', 'muted')] }));
    for (const settled of [false, true]) {
      for (let i = items.length - 1; i >= 0; i--) {
        const job = items[i]!;
        if ((job.phase === 'settled') !== settled) continue;
        const entry = jobLink(job.id, job.name);
        const group = groupName(job.group) ?? job.group;
        add(views.record, row(entry.key, job.name, group, () => jobDetail(job, group),
          () => [...toGroup(job.group), ...toExecution(job.executionId)],
          { group: '原生任务', status: jobStatus(job), tone: job.blocker || job.needsVerification || job.cancelPending ? 'warning' : 'muted',
            preview: () => [line(`原生任务状态：${jobStatus(job)}`),
              ...(job.blocker ? [line(diagnosticText(job.blocker.reason), 'warning')] : []), line(`下一步：${diagnosticText(job.next)}`)] }));
      }
    }
  }

  const currentReport = board.supervision?.current;
  const lead = currentDirectory?.coordinator;
  if (lead || teamName || ws.coordinatorMember || launch) {
    const current = plans.filter(plan => plan.phase === 'coordinator' && plan.runEpoch === ws.runEpoch);
    const key = id('coordinator', ws.runEpoch);
    const author = lead?.member ?? teamName ?? (ws.coordinatorMember ? teamMemberName(ws.coordinatorMember) : '协调者');
    const latest = currentReport?.epoch === ws.runEpoch && currentReport.coordinator === ws.coordinatorMember ? currentReport : undefined;
    const recent = latest ?? board.supervision?.history.findLast(report => report.epoch === ws.runEpoch && report.coordinator === ws.coordinatorMember);
    const assignment = lead?.task ?? board.goal;
    const step = currentPlanStep(current);
    const leadRole = lead?.role ?? launch?.role ?? past?.snapshot?.role;
    const role = `角色：${leadRole && leadRole !== 'task' ? roleName(leadRole) : '协调者'}`;
    const context = `${teamName ? `团队：${teamName} · ` : ''}目标 ${past?.missingBrief ? unknown : goalPin(goal?.revision ?? 0)}`;
    const address = !board.closed && !ws.recovery && lead?.status === 'running' ? lead.address : undefined;
    const failure = launch?.failure ?? past?.snapshot?.failure;
    const status = failure ? '启动失败' : past ? '历史派工' : board.closed ? '已归档'
      : lead ? directoryState(lead.status, true) : coordinatorActive ? '协调中' : launch ? launchStates[launch.phase] : '未确认在线';
    const reportHeading = recent === latest && coordinatorActive ? '最近汇报' : '最近记录的汇报';
    for (const plan of current) planLinks.set(plan.ownerKey, link(views.member, key, `协调者计划 · ${author}`));
    add(views.member, row(key, author, titleLine(effectiveText), () => [
      `当前目标：${effectiveText}`, role, `状态：${status}`, context, ...(past ? [] : [contact(address)]),
      ...(assignment && assignment !== effectiveText ? [`本轮派工：${assignment}`] : []),
      ...(board.projectGoal && board.projectGoal !== assignment ? [`本轮简报：${board.projectGoal}`] : []),
      ...(past && failure ? [`启动失败：${failure}`] : []),
      ...(step ? [`当前工作：${step.task}`, ...(step.reason ? [step.reason] : [])] : []),
      ...(launch ? [`启动状态：${launchStates[launch.phase]}`, ...(launch.failure ? [`启动失败：${launch.failure}`] : [])] : []),
      ...(current.length ? ['以下为协调者计划，不是用户要求。'] : []), ...planDetails(current),
      ...(recent ? ['', `${reportHeading} #${recent.id}`, recent.summary, ...recent.evidence, `下一步：${recent.next}`] : []),
    ], () => [goalLink, ...(recent ? [reportLink(recent.id)] : [])], {
      group: '协调者', status, tone: failure ? 'warning' : status === '协调中' ? 'accent' : 'muted',
      preview: () => [
        line(effectiveText), line(`${role} · ${context}`, 'muted'), ...(past ? [] : [line(contact(address), 'muted')]),
        ...(step ? [line(`当前工作：${step.task}${step.reason ? ` · ${step.reason}` : ''}`, stateTone(step.status))] : []),
        ...(failure ? [line(failure, 'warning')] : []),
        ...planPreview(current), ...(recent ? [section(reportHeading), line(`报告 #${recent.id}：${recent.summary}`)] : []),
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
    const name = executionMemberName(execution);
    const target = executionLink(execution.id, name);
    const active = coordinatorActive && execution.active?.runEpoch === ws.runEpoch ? execution.active : undefined;
    const state = executionStatus(execution, board);
    const latest = execution.active ?? execution.history.at(-1);
    const attemptLinks = new Map<string, PanelLink>();
    const executionRecords = recordsByExecution.get(execution.id) ?? [];
    const branch = groupName(execution.groupId);
    const planningGroup = groupName(execution.planningGroupId ?? executionRecords[0]?.groupId);
    const separatePlan = execution.planningGroupId !== execution.groupId ? execution.planningGroupId : undefined;
    const group = planningGroup ?? branch ?? '专家';
    const memberDirectory = directoryExperts.get(name);
    let latestPlans: readonly PublicTeamPlan[] = [];
    const attempts = execution.history.toReversed();
    if (execution.active) attempts.unshift(execution.active);
    if (attempts.length) membersWithAttempts.add(name);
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
      if (attempt === latest) latestPlans = owned;
      const activity = attempt.runEpoch === ws.runEpoch ? observed.get(id(execution.id, ref)) : undefined;
      const memberName = teamMemberName(attempt.member);
      const member = link(views.member, key, `${current ? '成员' : '历史执行'} · ${memberName}`);
      if (attempt.attemptId) {
        let matches = memberLinks.get(attempt.attemptId);
        if (!matches) memberLinks.set(attempt.attemptId, matches = []);
        matches.push(member);
      }
      attemptLinks.set(key, member);
      for (const plan of owned) planLinks.set(plan.ownerKey, member);
      const citations = unique([...(recordsByAttempt.get(ref) ?? []), ...executionRecords]);
      const citation = citations[0];
      const batch = summary?.batchId;
      const batchTarget = batch && batchNames.has(batch) ? batchLink(batch) : undefined;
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
      const currentEntry = current && !stale ? memberDirectory : undefined;
      const task = currentEntry?.task ?? attempt.task;
      const role = `角色：${roleName(currentEntry?.role ?? attempt.role)}`;
      const taskTitle = titleLine(task) ?? citation?.title ?? owned[0]?.list[0]?.items[0]?.task ?? titleLine(report?.summary);
      const step = current ? currentPlanStep(owned) : undefined;
      const blocker = current ? execution.reason : summary?.reason;
      const context = [teamName && attempt.runEpoch === ws.runEpoch && `团队：${teamName}`, planningGroup && `小组：${planningGroup}`,
        branch && (branch !== planningGroup || !planningGroup) && `分支：${branch}`,
        `目标 ${goalPin(attempt.goalRevision)}`].filter(Boolean).join(' · ');
      const stateDetail = !current ? '历史尝试，不代表当前执行。' : admission(attempt);
      const address = preferred && !ws.recovery ? currentEntry?.address : undefined;
      const historicalActivity = !current || stale;
      const activityLabel = historicalActivity ? '历史活动' : '原生活动';
      const status = stale ? stateName(memberState) : address && currentEntry ? directoryState(currentEntry.status)
        : current || report ? stateName(memberState) : '历史记录';
      const evidenceBranch = attempt === latest ? execution.groupId : undefined;
      const memberDetail = (full?: Report | null) => {
        const saved = evidenceBranch && branchFiles.get(evidenceBranch);
        return [
          ...(task ? [`本人任务：${task}`] : taskTitle ? [`任务：${taskTitle}`] : []),
          ...(attempt.context ? [`本批共享简报：${attempt.context}`] : []),
          role, `状态：${status}`, context, stateDetail, ...(current ? [contact(address)] : []),
          ...(attempt.runEpoch === ws.runEpoch ? [`团队目标：${effectiveText}`,
            ...(board.goal !== effectiveText ? [`协调者派工：${board.goal}`] : []),
            ...(board.projectGoal && board.projectGoal !== board.goal && board.projectGoal !== attempt.context
              ? [`团队简报：${board.projectGoal}`] : [])] : []),
          ...(step ? [`当前工作：${step.task}${step.reason ? ` · ${step.reason}` : ''}`] : []),
          ...(blocker ? [`记录原因：${blocker}`] : []),
          ...(activity?.map(task => `${activityLabel}：${ompState(task, historicalActivity)}`) ?? []),
          ...attemptDetails(attempt, stale), ...planDetails(owned),
          ...(memberFiles.get(fileKey)?.map(item => `${item.status}：${paths(item.paths)}`) ?? []),
          ...(saved ? [`最近一次分支保存：${paths(saved.paths)}（不代表本次尝试改动或已落盘）`] : []),
          ...(report ? ['', `交件报告 · ${stateName(report.outcome)}`, ...handoffDetails(report, full)] : []),
          '', `尝试版本：r${attempt.version} · 轮次 ${attempt.runEpoch ?? unknown}`,
          `执行编号：${execution.id} · 尝试编号：${ref}`,
        ];
      };
      const memberRow = row(key, memberName, taskTitle, memberDetail, () => {
        const saved = evidenceBranch && branchFiles.get(evidenceBranch);
        return [target, goalLink, ...toGroup(execution.groupId), ...toGroup(separatePlan),
          ...citations.map(item => ticketLink(item.id, item.title)),
          ...(handoffTarget ? [handoffTarget] : []), ...(batchTarget ? [batchTarget] : []),
          ...(memberFiles.get(fileKey)?.filter(item => item.target.key !== batchTarget?.key).map(item => item.target) ?? []),
          ...(saved ? [saved.target] : [])];
      }, {
        group: current ? group : `执行历史 · ${group}`, preferred, ref: citation?.name,
        status, tone: stateTone(memberState),
        preview: () => {
          const files = memberFiles.get(fileKey);
          const saved = evidenceBranch && branchFiles.get(evidenceBranch);
          const byStatus = new Map<string, { paths: Set<string>; tone: Tone }>();
          for (const item of files ?? []) {
            let bucket = byStatus.get(item.status);
            if (!bucket) byStatus.set(item.status, bucket = { paths: new Set(), tone: item.tone });
            for (const path of item.paths) bucket.paths.add(path);
          }
          return [
            ...(taskTitle ? [line(taskTitle)] : []),
            ...(task && task !== taskTitle ? [line(task)] : citation?.brief ? [line(citation.brief)] : []),
            line(`${role} · ${context}`, 'muted'),
            ...(current ? [line(contact(address), 'muted')] : [line(stateDetail, 'muted')]),
            ...(current && !attempt.sid ? [line(stateDetail, 'muted')] : []),
            ...(stale ? [line(superseded, 'warning')] : []),
            ...(activity?.map(task => line(`${activityLabel}：${ompState(task, historicalActivity)}`)) ?? []),
            ...(step ? [line(`当前工作：${step.task}${step.reason ? ` · ${step.reason}` : ''}`, stateTone(step.status))] : []),
            ...(blocker ? [line(blocker, stateTone(memberState))] : []),
            ...planPreview(owned),
            ...(byStatus.size ? [section('文件变更'), ...[...byStatus].flatMap(([status, item]) => pathPreview(item.paths, status, item.tone))]
              : report || saved ? [] : [section('文件变更'), line('尚未记录文件变更。', 'muted')]),
            ...(saved ? [section('分支保存记录'), ...pathPreview(saved.paths, saved.status, 'muted'),
              line('分支保存不代表本次尝试改动或已落盘。', 'muted')] : []),
            ...(report ? [section('交件报告'), line(report.summary, stateTone(report.outcome))] : []),
          ];
        },
      });
      if (readFull) {
        memberRow.expandedDetail = () => memberDetail(readFull() ?? null);
        memberRow.searchDetail = searchDetail;
      }
      addMember(group, current, memberRow);
      if (report && handoffTarget) {
        const detail = (full?: Report | null) => [
          `报告人：${memberName}`, ...handoffDetails(report, full),
          ...(batch ? [`交件批次：${batch}`] : []),
          `执行编号：${execution.id} · 尝试编号：${ref}`,
        ];
        const handoff = row(handoffTarget.key, handoffTarget.label, report.summary, detail,
          () => [target, member, ...(batchTarget ? [batchTarget] : [])], {
            group: '执行历史', status: stateName(report.outcome), ref: citation?.name, tone: stateTone(report.outcome),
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
    const citations = latest?.attemptId ? unique([...(recordsByAttempt.get(latest.attemptId) ?? []), ...executionRecords]) : executionRecords;
    const title = titleLine(latest?.task) ?? citations[0]?.title ?? group;
    const groupContext = planningGroup ? `小组：${planningGroup}${branch && branch !== planningGroup ? ` · 工作分支：${branch}` : ''}`
      : branch ? `工作分支：${branch}` : '未记录所属小组。';
    const latestReport = latest !== execution.active ? (latest as RecordEntry | undefined)?.report : undefined;
    const step = active ? currentPlanStep(latestPlans) : undefined;
    add(views.task, row(target.key, name, title, () => [
      `任务：${title}`, `负责人：${name}`, groupContext,
      `执行状态：${status}${unverified ? '（已有记录，未核实在线）' : ''}`,
      active ? admission(active) : '未核实有在线尝试。',
      ...(latest?.task && latest.task !== title ? [`工作说明：${latest.task}`] : []),
      ...(latest?.context ? [`本批共享简报：${latest.context}`] : []),
      ...(step ? [`当前工作：${step.task}${step.reason ? ` · ${step.reason}` : ''}`] : []),
      ...(execution.reason ? [`最近进展：${execution.reason}`] : []),
      ...(latest ? [...(!active ? ['最近一次记录：'] : []), ...attemptDetails(latest, state === 'stale')] : []),
      ...planDetails(latestPlans),
      ...(latestReport ? ['最近交件报告', latestReport.summary] : []),
      ...execution.history.map(attempt => `${teamMemberName(attempt.member)} · ${stateName(attempt.report?.outcome ?? attempt.state)}`),
      `执行编号：${execution.id}`,
    ], () => [...toGroup(execution.groupId), ...toGroup(separatePlan), ...attemptLinks.values(),
      ...citations.map(record => ticketLink(record.id, record.title))], {
      group: '实际执行', status, ref: citations[0]?.name, tone: unverified ? 'warning' : stateTone(state),
      preview: () => [
        line(title), line(`负责人：${name} · ${groupContext}`, 'muted'),
        line(active ? admission(active) : '未核实有在线尝试。', 'muted'),
        ...(latest?.task && latest.task !== title ? [line(latest.task)] : []),
        ...(execution.reason || step || latestReport ? [section('最近进展'),
          ...(execution.reason ? [line(execution.reason, stateTone(state))] : []),
          ...(step ? [line(`${step.task}${step.reason ? ` · ${step.reason}` : ''}`, stateTone(step.status))] : []),
          ...(latestReport ? [line(`最近交件报告：${latestReport.summary}`)] : [])] : []),
        ...planPreview(latestPlans),
      ],
    }));
    forGroup(execution.groupId, target);
    if (separatePlan) forGroup(separatePlan, target);
  }
  for (const record of records) {
    const linkedAttempts = (record.attemptIds ?? []).flatMap(key => memberLinks.get(key) ?? []);
    const target = ticketLink(record.id, record.title);
    const status = stateName(record.recordStatus);
    const group = groupName(record.groupId);
    add(views.task, row(target.key, record.title, record.brief, () => [
      record.brief, `工单状态：${status} · r${record.recordRev ?? 0}`,
      `负责人：${record.assignee ?? unknown} · 小组：${group ?? unknown}`,
      ...(record.progress ? [`已记录进度：${record.progress}`] : []), ...(record.reason ? [record.reason] : []),
      ...(record.migrationWarning ? [record.migrationWarning] : []),
      '仅为工单记录，不能证明正在执行、已有工作区权限或已经交付。',
      '', '关联记录', `工单编号：${record.id}`, `前置工单：${list(record.depends)}`, `执行引用：${list(record.executionIds)}`,
      `尝试引用：${list(record.attemptIds)}`, `交件引用：${list(record.handoffIds)}`,
    ], () => [...toGroup(record.groupId), ...record.depends.filter(key => recordsById.has(key)).map(key => ticketLink(key, recordsById.get(key)?.title)),
      ...(record.executionIds ?? []).flatMap(toExecution), ...linkedAttempts, ...(record.handoffIds ?? []).filter(key => batchNames.has(key)).map(batchLink)], {
      group: '工单', status, ref: record.name !== record.title ? record.name : undefined, tone: stateTone(record.recordStatus),
      preview: () => [line(record.brief),
        ...(record.assignee ? [line(`负责人：${record.assignee}`)] : []),
        ...(group ? [line(`小组：${group}`, 'muted')] : []),
        ...(record.progress || record.reason ? [section('最近进展'),
          ...(record.progress ? [line(record.progress)] : []),
          ...(record.reason ? [line(record.reason, stateTone(record.recordStatus))] : [])] : [])],
    }));
    if (record.groupId) forGroup(record.groupId, target);
  }
  for (const plan of plans) {
    if (planLinks.has(plan.ownerKey)) continue;
    const key = id('plan', plan.ownerKey);
    const title = `${plan.historical ? '历史计划' : '计划'} · ${teamMemberName(plan.member)}`;
    const ref = plan.executionId ?? plan.ticket;
    const group = groupName(plan.group) ?? '其他计划';
    addMember(group, !plan.historical, row(key, title, plan.list[0]?.items[0]?.task, () => [
      `计划负责人：${teamMemberName(plan.member)}`, `小组：${group}`,
      ...(plan.phase === 'coordinator' ? ['此计划由协调者编写，不是用户要求。'] : []),
      ...planDetails([plan]), ...(ref ? [`执行引用：${ref}`] : []),
    ], undefined, { group: plan.historical ? `执行历史 · ${group}` : group,
      status: plan.historical ? '历史记录' : '已记录', preview: () => planPreview([plan]) }));
    planLinks.set(plan.ownerKey, link(views.member, key, title));
  }
  let preferredPicked = false;
  for (const { current } of [...memberRows.values()].sort((a, b) => Number(b.current.some(item => item.preferred)) - Number(a.current.some(item => item.preferred)))) {
    for (const member of current.sort((a, b) => Number(!!b.preferred) - Number(!!a.preferred))) {
      if (member.preferred) {
        member.preferred = !preferredPicked;
        preferredPicked = true;
      }
      add(views.member, member);
    }
  }
  for (const member of directoryExperts.values()) {
    if (membersWithAttempts.has(member.member)) continue;
    add(views.member, directoryOnlyRow(member.address && (board.closed || ws.recovery || currentDirectory?.status !== 'running')
      ? { ...member, address: undefined } : member));
  }
  for (const { historical } of memberRows.values()) for (const member of historical) add(views.member, member);
  if (plans.length) add(views.record, row('plans', '团队计划', `已记录 ${plans.length} 份`, () =>
    ['计划与 OMP 活动、工单和交件证据独立记录。可在「成员」查看具体步骤。'], () => unique(planLinks.values()),
    { group: '执行历史', preview: () => [line(`已记录 ${plans.length} 份计划，可关联到成员查看步骤。`)] }));
  if (ompTasks) add(views.record, row('omp', 'OMP 执行活动', `观察到 ${ompTasks.length} 项`, () =>
    ompTasks.length ? ompTasks.map(task =>
      `${teamMemberName(task.member)} · ${ompState(task)}${task.stale ? ' · 已过期' : ''} · 执行编号 ${task.executionId}`) :
      ['观测样本没有匹配到专家尝试。准备与清理可在「原生任务」查看。'],
    () => ompTasks.flatMap(task => memberLinks.get(task.attemptId) ?? []),
    { group: '原生任务', preview: () => [line(`匹配到 ${ompTasks.length} 项原生活动。准备与清理记录请查看原生任务。`)] }));

  for (const group of past?.snapshot?.groups ?? []) {
    const branch = link(views.change, id('branch', group.groupId), `${group.kind === 'main' ? '虚拟主线' : '虚拟分支'} · ${group.name}`);
    const detail = () => [`本轮结束时的保存版本：${group.head || unknown}`, ...(group.purpose ? [group.purpose] : [])];
    add(views.task, row(groupLink(group.groupId).key, group.name, group.purpose, detail, () => [branch, ...groupLinks.get(group.groupId) ?? []],
      { group: '小组', status: '历史记录' }));
    add(views.change, row(branch.key, branch.label, group.head, detail, () => [groupLink(group.groupId, group.name)],
      { group: '虚拟分支', status: '历史记录' }));
  }
  const events = past ? [] : allEvents(board, db).reverse();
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
      const access = `团队编号 ${ws.goalId} · 小组编号 ${group.groupId}`;
      const status = group.state === 'discarded' ? '已弃用' : group.state === 'paused' ? '已暂停' : conflict ? '分支冲突' : group.legacyDraft ? '旧草稿待恢复'
        : main ? group.head ? '已保存主线' : '主线未建立' : pendingMerge ? '已保存 · 未合入' : group.pushedHead ? '已合入主线' : '分支起点';
      const tone = conflict || group.legacyDraft || ledger?.state.fence || ledger?.state.issue ? 'warning' : 'muted';
      const head = group.head || unknown;
      const branch = link(views.change, id('branch', group.groupId), `${main ? '虚拟主线' : '虚拟分支'} · ${group.name}`);
      const receipt = group.head && (main || group.head !== group.fork) && savedPaths?.get(ws.goalId, group.groupId, group.head);
      const saved = receipt ? JSON.parse(receipt.paths) as string[] : undefined;
      const fileStatus = '已保存（虚拟）';
      if (saved?.length) branchFiles.set(group.groupId, { paths: saved, status: fileStatus, target: branch });
      let draft: string | undefined;
      const draftStatus = () => {
        if (draft !== undefined) return draft;
        try {
          const tail = ws.baselineId && stoppedWorkspaceTail(ws.root, ws.baselineId, nativeWorkspaceGroup(group.groupId, ws.nativeScope));
          if (tail && tail.generation === group.mountGeneration) return draft = tail.dirty ?
            '工作区草稿：原生日志记录了未保存的改动。' : '工作区草稿：这次采样的原生日志未记录未保存的改动。';
        } catch { /* Unknown or inaccessible native journal data is not evidence of a clean workspace. */ }
        return draft = '工作区草稿：本次挂载没有可核实的原生日志。';
      };
      const detail = () => [
        `小组：${group.name} · ${status}`, ...(!main ? [`配置成员：${list(group.memberNames)}`] : []), ...(group.purpose ? [group.purpose] : []),
        `已保存${main ? '主线' : '分支'}版本：${head}`,
        ...(!main ? [`分支起点：${group.fork ?? unknown}`, `已合入主线的分支版本：${group.pushedHead ?? unknown}`] : []),
        `当前已保存主线：${ws.head ?? unknown}`,
        ...(saved?.length ? [`此版本保存的路径：${paths(saved)}`] : []),
        draftStatus(), '未保存的草稿不算已保存或已交付成果。',
        ...(active.length ? [`当前执行：${list(active.map(executionMemberName))}`] : []),
        ...(group.legacyDraft ? ['保留的旧版草稿尚未转换成已保存分支。'] : []),
        ...(ledger?.state.fence || ledger?.state.issue || ledger?.state.branchInstall
          ? [`有待核实的分支操作。运行 ${reconcile} 查看。`] : []),
        '', `检查点：${ledger?.state.checkpoint?.id ?? unknown}`,
        `用 board_query 的 changes 查询查看保存及合入回执。${access}`,
      ];
      const presentation = { status, tone, preview: () => [
        ...(group.purpose ? [line(group.purpose)] : []),
        line(`${main ? '已保存主线' : '已保存分支'}：${head}`),
        ...(!main && group.pushedHead ? [line(`已合入主线的分支版本：${group.pushedHead}`)] : []),
        ...(saved?.length ? [section('此版本保存的文件'), ...pathPreview(saved, fileStatus, 'muted')] : []),
        line('草稿、虚拟合入与真实落盘分别记录。', 'muted'),
      ] } satisfies Pick<PanelRow, 'status' | 'ref' | 'tone' | 'preview'>;
      add(views.task, row(groupLink(group.groupId).key, group.name, group.purpose, detail,
        () => [branch, ...related(), ...(jobsByGroup.get(group.groupId)?.map(job => jobLink(job.id, job.name)) ?? [])],
        { group: '小组', ...presentation }));
      add(views.change, row(branch.key, branch.label, saved ? pathLabel(saved, group.purpose ?? group.name) : group.purpose, detail,
        () => [groupLink(group.groupId, group.name), ...related()], { group: '虚拟分支', ...presentation }));
      if (conflict && group.state !== 'discarded') {
        for (const [index, item] of conflict.conflicts.entries()) {
          const target = link(views.change, id('branch-conflict', group.groupId, index), `分支冲突 · ${pathLabel(item.paths, group.name)}`);
          add(views.change, row(target.key, target.label, `${group.name} · ${conflictKind(item.kind)}`, () => [
            item.reason, `路径：${paths(item.paths)}`,
            `涉及范围：${item.scope === 'draft' ? '保留的草稿' : '团队主线'}`,
            `合入基线：${conflict.base} · 专家保存版本：${conflict.source} · 主线版本：${conflict.main}`,
            '重新交件前请核对双方改动。保存分支不代表已经合入主线。',
            '', `用 board_query 的 conflicts 查询查看比较证据。${access}`,
          ], () => [branch, groupLink(group.groupId, group.name)], { group: '分支冲突', status: '待解决', tone: 'warning',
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
    const status = !ws.head ? '未确认同步目标' : behind ? '待同步' : '已同步';
    const groupState = { planning: '规划中', active: '已启动', paused: '已暂停', discarded: '已弃用' }[group.state];
    if (!group.kind) add(views.task, row(groupLink(group.groupId).key, group.name, group.purpose, () => [
      ...(group.purpose ? [group.purpose] : []), `配置成员：${list(group.memberNames)}`,
      `当前执行：${list(active.map(execution => `${executionMemberName(execution)}（${stateName(executionStatus(execution))}）`))}`,
      `小组状态：${groupState}${group.reason ? ` · ${group.reason}` : ''}`, `同步：${status}`,
      `已应用视图：${group.head} · 已同步至：${group.syncedRev} · 目标：${ws.head ?? unknown}`,
      `已确认真实输入：${ws.realRev ?? unknown} · 工作版本：r${group.workRev}`,
      ...(behind && pending ? [pending.summary] : []),
      ...(ledger?.state.issue ? [`审计问题：${ledger.state.issue.id} · 下一步：恢复最近可信的检查点。`] : []),
      ...(ledger?.state.fence ? ['工作区仍有操作占用分支，尚不能确认资源已释放。'] : []),
      `检查点：${ledger?.state.checkpoint?.id ?? unknown}`,
      `未封存草稿：${ledger ? drafts.length : unknown} · 未结算操作：${ledger ? operations.length : unknown}`,
      ...(jobsByGroup.get(group.groupId)?.map(job => `${job.name}：${jobState(job)} · ${stageName(job.stage)}`) ?? []),
    ], () => [...related(), ...(jobsByGroup.get(group.groupId)?.map(job => jobLink(job.id, job.name)) ?? [])], {
      group: '小组', status, tone: behind || ledger?.state.issue ? 'warning' : 'muted',
      preview: () => [
        line(`小组状态：${groupState}`), ...(group.purpose ? [line(group.purpose)] : []),
        line(`当前尝试 ${active.length} 项${ledger ? ` · 未封存记录 ${drafts.length} 项 · 待结算操作 ${operations.length} 项` : ''}`),
        ...(behind && pending ? [line(pending.summary, 'warning')] : []),
      ],
    }));
    for (const fragment of drafts) {
      const changed = deltaPaths(fragment.files);
      const key = id('draft', group.groupId, fragment.id);
      const target = link(views.change, key, `组内草稿 · ${pathLabel(changed, group.name)}`);
      const fragmentStatus = fragmentStates[fragment.status];
      const author = fragment.member ? teamMemberName(fragment.member) : '未记录';
      add(views.change, row(key, pathLabel(changed, '组内草稿'), `${group.name} · ${author}`, () => [
        `路径：${paths(changed)}`, `小组：${group.name} · 状态：${fragmentStatus}`, '这不是工作树落盘证据。',
        '', attribution(fragment), `操作编号：${fragment.callId}`, `前置草稿：${list(fragment.prerequisites)}`,
      ], () => [groupLink(group.groupId, group.name), ...toExecution(fragment.ticketId)], {
        group: '组内草稿', status: fragmentStatus, tone: 'warning',
        preview: () => [...pathPreview(changed, fragmentStatus, 'warning'), line(`作者：${author} · 小组：${group.name}`), line('这不是工作树落盘证据。', 'muted')],
      }));
      forGroup(group.groupId, target);
      recordFiles(group.groupId, [fragment], fragmentStatus, 'warning', target);
    }
    for (const operation of operations) {
      const target = link(views.record, id('operation', group.groupId, operation.callId), `待结算操作 · ${teamMemberName(operation.attempt.member)}`);
      add(views.record, row(target.key, target.label, group.name, () => [
        `小组：${group.name} · 阶段：${stageName(operation.phase)}`, `路径：${operation.paths === null ? '范围尚未审计' : paths(operation.paths)}`,
        '', '诊断索引',
        `操作编号：${operation.callId}`, `原生作业编号：${list(operation.job?.ids)}`,
        `操作检查点：${operation.start.id}（序号 ${operation.start.seq}）`,
        ...(operation.job?.terminal?.map(job => `${job.id}：${nativeState(job.status)}`) ?? []),
      ], () => [groupLink(group.groupId, group.name), ...toExecution(operation.attempt.id)], {
        group: '诊断', status: '待结算', tone: 'warning',
        preview: () => operation.paths === null ? [line('操作范围尚未审计。', 'muted')] : pathPreview(operation.paths, '待结算', 'warning'),
      }));
      forGroup(group.groupId, target);
    }
  }

  for (const [index, check] of publicRequiredChecks(board).entries()) {
    const label = { missing_definition: '缺少检查定义', missing_evidence: '未记录证据',
      historical_evidence_only: '仅有历史证据', evidence_recorded: '快照证据已记录' }[check.status];
    const scopeLabel = check.scope === 'candidate' ? '最终交付输入' : '开发输入';
    add(views.delivery, row(id('required-check', check.name, index), check.name, scopeLabel, () => [
      `检查范围：${scopeLabel}`, `状态：${label}`,
      check.definitionDigest ? `绑定的检查定义：${check.definitionDigest}` : '启动时可用 --checks-file 提供可信检查定义。',
      ...check.evidence.map(proof => `${proof.historical ? '历史批次' : '交件批次'} ${proof.batchId} · 已检查快照 ${proof.candidateTree}`),
      '快照证据不能证明当前最终交付输入已通过检查。',
    ], () => check.evidence.filter(proof => batchNames.has(proof.batchId)).map(proof => batchLink(proof.batchId)),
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
    const status = verified ? '已落盘' : noWrite ? batch.referencedBatchId ? '引用早期批次' : '未写文件' :
      historicalShare ? '历史虚拟共享' : incomplete ? '落盘证据不完整' : '历史批次';
    const tone = verified ? 'success' : incomplete ? 'warning' : 'muted';
    const changed = unique([...(verified ? publication.paths : batch.paths), ...deltaPaths(verified ? publication.files : batch.files)]);
    const group = groupName(batch.sourceGroup);
    const issuer = actualById.get(batch.ticketId);
    const producer = issuer?.history.findLast(item => item.attemptId === batch.producerAttemptId && item.batchId === batch.batchId);
    const report = producer?.report;
    const author = producer ? teamMemberName(producer.member) : issuer?.name;
    const authors = unique(batch.fragments.flatMap(fragment => fragment.member ? [teamMemberName(fragment.member)] : []));
    const handoff = batch.outcome === 'ready' ? '中间交件' : unsealed ? '提交未封存' : '最终交件';
    const checkTarget = link(views.delivery, id('check', batch.batchId), `批次检查 · ${batchNames.get(batch.batchId)}`);
    add(views.delivery, row(target.key, target.label, titleLine(report?.summary) ?? pathLabel(changed, group ?? handoff), () => [
      `${handoff} · ${status}`, ...(report ? [report.summary] : []), `路径：${paths(changed)}`,
      ...(author ? [`提交人：${author}`] : []), ...(group ? [`来源小组：${group}`] : []),
      ...(batch.goalRevision === undefined ? [] : [`执行目标：${goalPin(batch.goalRevision)}`]),
      ...conditionPins(batch.conditionRevisions),
      ...(batch.issuerSuperseded || staleAttempts.has(batch.producerAttemptId) ? [superseded] : []),
      ...(unsealed ? ['本次提交未封存发起交件的尝试。'] : []),
      ...(batch.referencedBatchId ? [`引用批次：${batch.referencedBatchId}`,
        ...(noWrite ? ['本回执没有写入真实工作树文件。'] : [])] : []),
      ...(verified ? [`工作树版本：${publication.publishedRev}`, `已核实落盘回执：${publication.diskReceipts.length} 份`,
        ...(journal?.kind === 'handoff' ? [] : ['这是旧版工作树批次。'])] :
        historicalShare ? [`虚拟版本：${historicalShare}`, `共享路径：${paths(batch.sharedPaths ?? batch.paths)}`,
          '共享回执不能证明写入过真实工作树。'] : []),
      `批次检查：已记录 ${batch.checks.length} 项`, '文件落盘不等于 Git 提交。',
      '', `交件批次编号：${batch.batchId} · 执行编号：${batch.ticketId}`, ...batch.fragments.map(attribution),
    ], () => [...toGroup(batch.sourceGroup), ...toExecution(batch.ticketId),
      ...(batch.referencedBatchId && batchNames.has(batch.referencedBatchId) ? [batchLink(batch.referencedBatchId)] : []),
      ...(batch.checks.length ? [checkTarget] : [])], {
      group: '交件批次', status, tone,
      preview: () => [section(handoff), ...(report ? [line(report.summary)] : []), ...pathPreview(changed, status, tone),
        ...(author ? [line(`提交人：${author}${group ? ` · 小组：${group}` : ''}`)] : []),
        line(batch.checks.length ? `已记录 ${batch.checks.length} 项检查。` : '尚未记录检查证据。', 'muted'),
        line('此交件不等于 Git 提交。', 'muted')],
    }));
    forGroup(batch.sourceGroup, target);
    if (changed.length) add(views.change, row(id('batch-paths', batch.batchId), pathLabel(changed, '批次文件'),
      report ? titleLine(report.summary) : group ?? handoff, () => [
        `状态：${status}`, `路径：${paths(changed)}`, ...(report ? [report.summary] : []),
        ...(group ? [`来源小组：${group}`] : []), `交件批次：${batch.batchId}`,
        ...(verified ? ['落盘回执不等于 Git 提交。'] : []), ...batch.fragments.map(attribution),
      ],
      () => [target], {
        group: verified ? '真实工作树' : '历史与待核实文件', status, tone,
        preview: () => [...pathPreview(changed, status, tone), ...(authors.length ? [line(`作者：${list(authors)}`)] : []),
          ...(report ? [line(report.summary)] : []), ...(verified ? [line('落盘回执不等于 Git 提交。', 'muted')] : [])],
      }));
    if (!noWrite) recordFiles(batch.sourceGroup, batch.fragments, status, tone, target,
      historicalShare ? batch.sharedPaths ?? batch.paths : changed);
    if (batch.checks.length) {
      add(views.delivery, row(checkTarget.key, checkTarget.label, group,
        () => [...batch.checks.map(check => `${check.name}：已通过 · 已检查快照 ${check.candidateTree}`), `交件批次编号：${batch.batchId}`], () => [target], {
          group: '检查证据', status: '快照证据', tone: 'muted',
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
    add(views.delivery, row(target.key, target.label, '历史工作树批次', () => [
      `交件批次编号：${batch.batchId}`, `记录的工作树版本：${batch.publishedRev}`, `路径：${paths(changed)}`, ...batch.fragments.map(attribution),
      verified ? `已核实落盘回执：${batch.diskReceipts.length} 份` : '落盘证据不完整。',
      '历史工作树回执不等于 Git 提交。',
    ], () => toGroup(batch.sourceGroup), { group: '交件批次', status, tone, preview: () => pathPreview(changed, status, tone) }));
    if (changed.length) add(views.change, row(id('batch-paths', batch.batchId), pathLabel(changed, '历史批次文件'), '历史工作树批次',
      () => [`路径：${paths(changed)}`, `记录的状态：${status}`, `交件批次编号：${batch.batchId}`, ...batch.fragments.map(attribution)], () => [target], {
        group: verified ? '真实工作树' : '历史与待核实文件', status, tone,
        preview: () => pathPreview(changed, status, tone),
      }));
    forGroup(batch.sourceGroup, target);
    recordFiles(batch.sourceGroup, batch.fragments, status, tone, target, changed);
  }
  for (const write of (board.worktreeWritebacks ?? []).toReversed()) {
    const changed = deltaPaths(write.files);
    const status = write.state === 'written_back' ? '历史写回' : '中止（有部分效果）';
    const tone = write.state === 'written_back' ? 'muted' : 'warning';
    add(views.change, row(id('archived-write', write.id), pathLabel(changed, '历史写回'), '历史工作树写回', () => [
      `真实工作树版本：${write.previousRealRev} → ${write.realRev}`, `路径：${paths(changed)}`, `落盘回执：${write.receipts.length} 份`,
      `写回编号：${write.id}`,
    ], () => write.batchIds.filter(key => batchNames.has(key)).map(batchLink),
    { group: '真实工作树', status, tone, preview: () => pathPreview(changed, status, tone) }));
  }
  const inputs = past ? [] : (realInputEvidence ?? readPanelInputs(board, db, firstInputHistoryFormat)).rows;
  for (const change of inputs) add(views.change, change);
  const inputKeys = new Set(inputs.map(item => item.key));
  const eventNames: Record<ChangeNotice['kind'], string> = {
    saved: '已保存组内变更', reverted: '已还原组内变更', published: '落盘记录', external: '外部变更',
    pending: '待同步', synced: '已同步', conflict: '冲突', 'stale-write': '过期写入',
    ready: '中间交件记录', outdated: '已过期', blocked: '受阻',
  };
  for (const event of events) {
    if (event.kind === 'external' && event.targetRev && inputKeys.has(id('external', event.targetRev))) continue;
    const key = id('event', event.eventId, event.seq);
    const label = eventNames[event.kind];
    const batch = event.batchId && batchNames.has(event.batchId) ? batchLink(event.batchId) : undefined;
    const recorded = event.kind === 'saved' || event.kind === 'reverted' ||
      !!batch && (event.kind === 'published' || event.kind === 'ready');
    const tab = recorded ? views.record : views.change;
    const tone = event.kind === 'conflict' || event.kind === 'pending' || event.kind === 'blocked' || event.kind === 'stale-write' ? 'warning' : 'muted';
    const group = tab === views.record ? '协作记录' : event.kind === 'external' ? '真实工作树' : '协作变更';
    const changed = unique([...event.paths, ...(event.diff ? deltaPaths(event.diff) : [])]);
    add(tab, row(key, pathLabel(changed, `${label} #${event.seq}`), groupName(event.groupId) ?? label, () => [
      event.summary, ...(event.conflict ? conflictDetails(event.conflict, groupNames) : [`路径：${paths(changed)}`]),
      `起点：${event.baseRev ?? unknown} · 目标：${event.targetRev ?? unknown} · 工作版本：${event.workRev ?? unknown}`,
      ...(event.conflict ? [] : (event.contributors ?? []).map(item => `作者：${item.member} · 版本 ${item.revision} · 执行编号 ${item.executionId}`)),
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
    const changed = result?.written;
    const change = changed?.length ? link(views.change, 'team-delivery-paths', '团队已写入的文件') : undefined;
    add(views.delivery, row(receipt.key, receipt.label, counts, () => [
      counts, `来源：团队主线 ${summary.revision}`, ...(summary.reason ? [diagnosticText(summary.reason)] : []),
      ...(result ? [
        `实际写入：${paths(result.written)}`, `已确认范围（含原本一致的路径）：${paths(result.accepted)}`,
        `尚未完成：${paths(result.remaining)}`, ...result.conflicts.map(conflict =>
          `${conflictKind(conflict.kind)} · ${paths(conflict.paths)}：${conflict.reason}`),
      ] : ['缺少逐路径记录，仅有数量，不能确定哪些文件已写入。']),
      '写回真实工作树不会改变或核实 Git 交付。',
      ...(board.teamDeliveryPending ? [`核对未结工作：${reconcile}`] : []),
      ...(past ? [`操作键：${summary.opKey}`] : ['', `用 board_query 的 delivery 查询读取回执。团队名称 ${teamName ?? unknown} · 操作键 ${summary.opKey}`]),
    ], () => [...(change ? [change] : []), link(views.delivery, 'worktree', '真实工作树'), gitLink],
    { group: '团队交付', status, tone, preview: () => [
      line(counts, tone), ...(summary.reason ? [line(diagnosticText(summary.reason), tone)] : []),
      ...(result?.written.length ? [section('已写入'), ...pathPreview(result.written, '已落盘', 'success')] : []),
      ...(result?.remaining.length ? [section('尚未完成'), ...pathPreview(result.remaining, '待处理', 'warning')] : []),
      line('文件落盘不等于 Git 提交。', 'muted'),
    ] }));
    if (change && changed) add(views.change, row(change.key, pathLabel(changed, change.label), '团队交付回执', () => [
      `实际写入：${paths(changed)}`, `来源：团队主线 ${summary.revision}`, `整批交付：${status}`,
      '这里只列回执中的实际写入，不包括原本已一致或尚未交付的路径。',
    ], () => [receipt], {
      group: '真实工作树', status: '已落盘', tone: 'success',
      preview: () => [...pathPreview(changed, '已落盘', 'success'), line(`整批交付：${status}`, tone)],
    }));
  }
  add(views.delivery, row(gitLink.key, gitLink.label, ws.targetRef, () => delivery.detail, () => gitReport ? [reportLink(gitReport.id)] : [], {
    group: 'Git 交付', status: delivery.status, tone: gitReport?.git.state === 'blocked' ? 'warning' : 'muted',
    preview: () => [
      line(`起点：${ws.targetRef ?? unknown}${startingCommit ? ` · ${startingCommit}` : ''}`),
      ...(gitReport ? [section('协调者报告'), line(`报告 #${gitReport.id}：${gitReport.summary}`),
        ...(gitReport.goalRevision !== undefined && gitReport.goalRevision !== goal?.revision ? [line('这份报告对应较早的目标版本。', 'muted')] : []),
        ...(gitReport.epoch !== ws.runEpoch ? [line('这份报告来自较早的运行轮次。', 'muted')] : []),
        ...(gitReport.git.state === 'committed' ? [line(`报告的提交：${gitReport.git.commit}`)] : [])] : [line(delivery.state)]),
      line(gitCaveat, 'muted'),
    ],
  }));
  add(views.delivery, row('worktree', '真实工作树', undefined, () => [
    `真实工作树：${ws.root}`, `已记录的工作树输入版本：${ws.realRev ?? unknown}`,
    '输入版本不能证明当前磁盘内容。请单独核对写回回执。',
  ], () => [...(board.teamDelivery ? [link(views.delivery, 'team-delivery', '团队交付回执')] : []), ...Array.from(batchNames.keys(), batchLink)], {
    group: '真实工作树', status: ws.realRev ? '已记录输入' : '未确认',
    preview: () => [line(ws.realRev ? `已记录工作树输入：${ws.realRev}` : '未确认真实工作树输入。'), line('文件落盘与 Git 提交分别取证。', 'muted')],
  }));
  const pending = board.publicationPending;
  if (pending) {
    const journal = readPublicationPlan(db, ws.goalId, pending.batchId);
    const progress = journal && journal.state === pending.state && journal.expectedMain === pending.mainRev &&
      journal.sourceGroup === pending.sourceGroup ? publicationProgress(journal) : undefined;
    const status = { prepared: '已准备', applying: '写入中', recovery_required: '需恢复' }[pending.state];
    const group = groupName(pending.sourceGroup);
    add(views.delivery, row(id('pending', pending.batchId), '未结算的工作树操作', group, () => [
      `来源小组：${group ?? unknown}`, `已确认真实输入：${ws.realRev ?? unknown}`, `状态：${status}`,
      ...(progress ? [progress.reason ? diagnosticText(progress.reason) : '此操作没有已结算的工作树回执。',
        ...progress.items.flatMap(item => pathVisible(item.path) ? [
          `${item.path} · ${diskOperations[item.operation]} · ${diskItemStates[item.state]}`,
        ] : [])] : ['没有可用的逐路径日志，磁盘结果未知。']),
      pending.state === 'recovery_required' ? '重复任何工作树操作前，请核对已记录的恢复日志。' : '请等待工作树操作结算。',
      `待结算批次：${pending.batchId}`,
    ], () => toGroup(pending.sourceGroup), { group: '真实工作树', status, tone: 'warning',
      preview: () => [
        line(progress ? '尚无已结算的落盘回执。' : '没有可用的逐路径日志，磁盘结果未知。', 'warning'),
        ...(progress ? pathPreview(progress.items.map(item => item.path), '结果待核实', 'warning') : []),
      ] }));
  }

  const supervision = board.supervision;
  const ended = supervision?.final;
  if (ended) add(views.record, row('ended', '协调已结束', teamMemberName(ended.coordinator),
    () => [ended.summary, new Date(ended.at).toISOString(), '结束运行不等于已交付。'], undefined,
    { group: '执行历史', status: '已结束', preview: () => [line(ended.summary), line('结束运行不等于已交付。', 'muted')] }));
  const reports = supervision?.history.filter(report => report.id !== currentReport?.id).reverse() ?? [];
  if (currentReport) reports.unshift(currentReport);
  for (const report of reports) {
    const target = reportLink(report.id);
    const latest = report === currentReport && coordinatorActive && report.epoch === ws.runEpoch && report.coordinator === ws.coordinatorMember;
    // Pre-upgrade archives can retain a singleton response and review status.
    const legacy = report as ProgressReport & { status?: string; replyTo?: number };
    const feedback = Array.isArray(report.feedback) ? report.feedback : report.feedback ? [report.feedback] : [];
    const author = teamMemberName(report.coordinator);
    const detail = () => [
      report.summary, `下一步：${report.next}`, `报告人：${author}`,
      `${reportReasons[report.reason] ?? '历史汇报'} · 记录 r${report.revision} · ${new Date(report.at).toISOString()}`,
      ...(report.goalRevision === undefined ? [] : [`目标版本：r${report.goalRevision}`]),
      ...(report.evidence.length ? ['', '报告证据', ...report.evidence] : []),
      ...(report.git ? [`协调者报告 Git ${gitStates[report.git.state]}${report.git.state === 'committed' ? ` · ${report.git.commit}` : ''}（未独立核验）`] : []),
      ...feedback.flatMap(item => ['', `${reportAdvice(item.decision)} · ${new Date(item.at).toISOString()}`, item.summary, ...item.evidence]),
      ...(report.ompTasks?.map(task => `汇报时的原生活动：${teamMemberName(task.member)} · ${ompState(task, true)}`) ?? []),
      ...(report.ompTasksOmitted ? [`另有 ${report.ompTasksOmitted} 项原生活动未列出。`] : []),
      ...(report.jobActivity ? ['', `汇报时的原生任务：${jobSummary(report.jobActivity.counts)}`,
        ...report.jobActivity.items.flatMap(job => [`${job.name} · ${jobState(job)}`, ...jobDetail(job, groupName(job.group))]),
        ...(report.jobActivity.itemsOmitted ? [`另有 ${report.jobActivity.itemsOmitted} 项原生任务未列出。`] : []),
        ...(report.jobActivity.blockersOmitted ? [`另有 ${report.jobActivity.blockersOmitted} 项作业阻塞未列出。`] : [])] : []),
      ...(legacy.status ? [`旧版报告状态：${legacy.status === 'adjust' || legacy.status === 'confirm' ? reportAdvice(legacy.status) : nativeState(legacy.status)}`] : []),
      ...(legacy.replyTo ? [`旧版回应：报告 #${legacy.replyTo}`] : []),
    ];
    add(views.record, row(target.key, target.label, report.summary, detail, report.git && report.id === gitReport?.id ? () => [gitLink] : undefined, {
      group: '协调者汇报', status: latest ? '最新' : '历史记录', ref: author, tone: report.reason === 'blocker' ? 'warning' : latest ? 'accent' : 'muted',
      preview: () => [line(report.summary), line(`下一步：${report.next}`),
        ...feedback.map(item => line(`${reportAdvice(item.decision)}：${item.summary}`))],
    }));
  }
  for (const item of feedback) {
    const actor = item.intent === 'direction' ? '用户要求' : '用户操作';
    const superseded = item.disposition === 'supersede';
    const status = superseded ? '已被替代' : item.executed ? '已记录效果' : '效果待确认';
    add(views.record, row(id('feedback', item.feedbackId), `${actor} #${item.feedbackId}`, item.text, () => [
      item.text, `类别：${actor} · 送达协调者：${item.delivered ? '已有记录' : '未确认'}`,
      `处理状态：${status}`, ...(item.replies.length ? [`历史回复 ${item.replies.length} 条`] : []),
    ], source?.feedbackId === item.feedbackId ? () => [goalLink] : undefined, {
      group: '用户要求', status, tone: item.executed && !superseded ? 'success' : 'muted',
      preview: () => [line(item.text), line(item.delivered ? '已记录送达协调者。' : '未确认已送达协调者。', 'muted')],
    }));
  }

  const sectionOrder = [
    [views.task, ['工单', '实际执行', '小组']],
    [views.change, ['真实工作树', '组内草稿', '分支冲突', '虚拟分支', '协作变更', '历史与待核实文件']],
    [views.delivery, ['团队交付', '交件批次', '检查证据', 'Git 交付', '真实工作树']],
    [views.record, ['协调者汇报', '用户要求', '执行历史', '目标与条件', '原生任务', '诊断', '协作记录']],
  ] as const;
  for (const [tab, sections] of sectionOrder) {
    const rank = new Map<string, number>(sections.map((name, index) => [name, index]));
    pages[tab]!.rows.sort((a, b) => (rank.get(a.group ?? '') ?? rank.size) - (rank.get(b.group ?? '') ?? rank.size));
  }
  return (tab: number) => pages[tab];
}
