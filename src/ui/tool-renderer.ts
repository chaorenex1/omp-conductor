import type { ToolResult } from '@oh-my-pi/pi-coding-agent/ui/tools/contract';
import { expandKeyLabel } from '@oh-my-pi/pi-coding-agent/ui/keys/hints';
import { currentTheme } from '@oh-my-pi/pi-tui/theme/runtime';
import type { ExtensionRows } from '@oh-my-pi/pi-coding-agent';
import { padTo, truncate, visibleWidth, wrap } from '@oh-my-pi/pi-tui/text/width';
import { clean, safeText, startupGuidance } from './text.ts';
import { type CardBlock, type CardTheme, type Fields, type Join, fields, glyphText, heading, label, line, list,
  paintBlocks, progressMeter, revision, text } from './tool-card.ts';
import { detailBlocks } from './tool-details.ts';
import { boardBlocks, changeBlocks, evidenceBlocks, executionStates, fileBlocks, groupBlocks, planBlocks, projectBlocks, recordStates,
  reportBlocks, roleBlocks, states, ticketBlocks } from './tool-layouts.ts';

const tools = {
  board: ['icon.list', '团队看板'], board_query: ['icon.search', '看板查询'], team_todo: ['tool.todo', '团队待办'],
  team_broadcast: ['icon.list', '团队广播'],
  project: ['tool.goal', '项目'], group: ['icon.branch', '分组'], ticket: ['icon.tag', '工单'], handoff: ['cmd.handoff', '交件'],
  supervise: ['tool.review', '进度汇报'],
} as const;
type Tool = keyof typeof tools;
export const teamToolNames = Object.keys(tools) as Tool[];
type Options = { expanded: boolean; isPartial: boolean; cancelled?: boolean };
interface Summary {
  tone: 'success' | 'error' | 'warning' | 'info' | 'running' | 'pending';
  title: string;
  meta?: string[];
  lead?: string;
  lines?: string[];
  blocks?: CardBlock[];
}

const actions: Record<string, string> = {
  create: '创建', revise: '修订', cancel: '取消', status: '更新状态', pause: '暂停', resume: '恢复', discard: '废弃',
  save: '保存虚拟主线', deliver: '交付到真实工作树', delivery: '真实工作树交付回执',
  baseline: '查看起点', update: '更新目标', complete: '登记目标完成', history: '查看历史', changes: '文件变更', inputs: '组内输入',
  conflicts: '内容冲突', receipt: '操作回执', ready: '中间交件', submit: '最终交件', blocked: '报告阻塞', view: '查看',
  plans: '团队计划', plan: '个人计划', roles: 'OMP 角色', inspect: '查看报告与证据', report: '发布报告', recovery: '恢复状态', diagnostics: '本地诊断',
  directory: '成员目录',
};
const planActions: Record<string, string> = {
  view: '查看', init: '建表', append: '追加', start: '开始', done: '完成', rm: '移除', abandon: '撤销',
};
const recoveryStates: Record<string, string> = {
  no_goal: '尚无已记录目标', closed: '目标已关闭', owner_active: '所有者仍活跃', owner_unknown: '所有者状态未知',
  ready_to_reconcile: '可核对停止轮次', ready_to_resume: '可继续目标', recovery_required: '需要恢复', blocked: '查询受阻',
};
const recoveryOwners: Record<string, string> = {
  none: '无', stopped: '已证实停止', active: '仍活跃', unknown: '未知',
};
const gitStates: Record<string, string> = {
  committed: '报告已本地提交', no_change: '报告无净变更', not_committed: '报告按用户要求未提交', blocked: '报告 Git 交付受阻',
};
const launchStates: Record<string, string> = {
  preparing: '准备中', ready: '已就绪，待入会', admitted: '已入会', cleaning: '正在清理', settled: '已结清',
};
const deliveryTitles: Record<string, string> = {
  delivered: '团队交付已确认', no_change: '无新增工作树交付', conflict: '工作树交付冲突',
  partial: '团队交付未全部完成', recovery_required: '团队交付需恢复',
};
const branchTitles: Record<string, string> = {
  saved: '已保存虚拟版本', merged: '已合入虚拟主线', no_change: '虚拟版本无变化', conflict: '分支合入冲突',
  pending: '分支操作待结算', report: '纯报告已记录 · 未改变文件', blocked: '阻塞报告已记录 · 未写入工作树',
};
const checkStates: Record<string, string> = {
  missing_definition: '缺少绑定的检查定义', missing_evidence: '未记录检查证据',
  historical_evidence_only: '仅有历史检查证据', evidence_recorded: '已记录快照证据',
};
const memberRoles = { coordinator: '协调者', expert: '专家', task: '临时专家' };
const directoryStates = { ...executionStates, ...launchStates, closed: '已归档', stopped: '已停止', stopping: '正在停止',
  idle: '空闲', parked: '已停驻', offline: '离线' };
const broadcastScopes: Record<string, string> = { all: '全体成员', coordinators: '协调者', experts: '专家' };
const broadcastStates = {
  sent: { tone: 'success', title: '广播已送达' },
  partial: { tone: 'warning', title: '广播部分送达' },
  failed: { tone: 'error', title: '广播失败' },
  empty: { tone: 'info', title: '没有可联系的收件人' },
} as const;
const recipientOutcomes = { delivered: '已送达', sent: '已送达', injected: '已送达', woken: '已送达（唤醒）',
  revived: '已送达（恢复）', failed: '失败' };

function callParts(name: Tool, a: Fields, data?: Fields) {
  const action = label(actions, text(a.action));
  const team = text(data?.teamName ?? fields(data?.workspace).teamName);
  if (name === 'board' || name === 'board_query') {
    if (data?.state === 'directory') return ['项目成员目录'];
    if (data?.state === 'project') return ['项目团队总览'];
  }
  switch (name) {
    case 'supervise': return [a.action === 'feedback' ? a.decision === 'confirm' ? 'Main 确认已读' : '主会话建议' : action,
      team || text(fields(data?.report).coordinator), !data && a.reportId ? `#${text(a.reportId)}` : ''];
    case 'board': return [a.action === 'directory' ? action : a.id ? '按工单查看' : a.executionId ? '按执行查看'
      : a.groupId ? '按组查看' : '团队总览',
      text(a.id ?? a.groupId), a.executionId ? text(fields(list(data?.executions)[0]).name ?? a.executionId) : '', team];
    case 'team_broadcast': return [label(broadcastScopes, text(a.scope ?? data?.scope))];
    case 'team_todo': return [a.all ? '查看全队' : label(planActions, text(a.op) || 'view'),
      text(fields(data?.plan).member ?? a.member ?? a.phase), data ? '' : revision(a.revision)];
    case 'board_query': return [a.action === 'report' ? '读取原报告' : a.view ? label(actions, text(a.view)) :
      a.action === 'history' ? '旧版承诺' : action || '查看', team, text(a.groupId ?? a.member ?? a.id ?? a.batchId ?? fields(data?.plan).member),
      !data && a.action === 'report' ? text(a.executionId) : '', !data ? text(a.attemptId) : ''];
    case 'project': return [a.action === 'view' ? '当前目标' : a.action === 'create' ? '创建目标' : action, revision(a.revision)];
    case 'group': return [a.action === 'revise' ? '修订成员' : action,
      text(fields(data?.group).name ?? a.name ?? a.groupId ?? fields(data?.group).groupId ?? data?.groupId)];
    case 'ticket': return [action, text(a.id ?? fields(data?.ticket).id ?? data?.id), data ? '' : revision(a.expectedRecordRev)];
    case 'handoff': return [a.kind === 'report' && a.outcome !== 'blocked' ? '纯报告' : label(actions, text(a.outcome)), text(a.batchId)];
  }
}

function preview(items: unknown[], describe: (item: Fields) => string) {
  const rows = items.slice(0, 3).map(item => describe(fields(item)));
  if (items.length > rows.length) rows.push(`另有 ${items.length - rows.length} 条`);
  return rows;
}

function directorySummary(data: Fields, expanded: boolean, join: Join): Summary {
  const teams = list(data.teams), outline = Boolean(data.continuation);
  const shownTeams = expanded ? teams.length : Math.min(teams.length, 4);
  const blocks: CardBlock[] = [];
  let contactable = 0;
  const memberRow = (member: Fields, kind: string) => [
    { text: text(member.member), style: 'strong' }, label(memberRoles, text(member.role)) || kind,
    label(directoryStates, text(member.status)), text(member.address) || '查询时不可联系',
    ...(expanded ? [text(member.task)] : []),
  ];
  for (let i = 0; i < teams.length; i++) {
    const team = fields(teams[i]);
    if (i < shownTeams) {
      const name = text(team.teamName), id = text(team.teamId), goal = text(team.goal);
      blocks.push(heading(join(name || id, label(directoryStates, text(team.status)))));
      if (expanded && name && id) blocks.push(line(`团队 ID：${id}`, 2));
      if (goal) blocks.push(line(`目标：${goal}`, 2));
    }
    if (outline) continue;
    const coordinator = fields(team.coordinator), experts = list(team.experts);
    if (coordinator.address) contactable++;
    for (const expert of experts) if (fields(expert).address) contactable++;
    if (i >= shownTeams) continue;
    const rows = [];
    if (text(coordinator.member)) rows.push(memberRow(coordinator, '协调者'));
    else blocks.push(line('未记录协调者', 2));
    const shown = expanded ? experts.length : Math.min(experts.length, 3);
    for (let j = 0; j < shown; j++) rows.push(memberRow(fields(experts[j]), '专家'));
    const columns: [string, number][] = [['成员', 10], ['角色', 8], ['状态', 12], ['联系地址', 20]];
    if (expanded) columns.push(['任务', 12]);
    if (rows.length) blocks.push({ kind: 'table', columns, rows });
    if (shown < experts.length) blocks.push(line(`另有 ${experts.length - shown} 名专家`, 2));
  }
  if (shownTeams < teams.length) blocks.push(line(`另有 ${teams.length - shownTeams} 个团队`));
  if (outline) blocks.push(line('使用 board_query 继续读取成员详情和地址。'));
  else if (contactable) blocks.push(line({ text: '列出的 IRC 地址在查询时可用。', style: 'dim' }));
  return { tone: 'info', title: outline ? '详情需分页读取' : `${teams.length} 个团队`,
    meta: outline ? [] : [`可联系 ${contactable} 人`], blocks };
}

function broadcastSummary(data: Fields, args: Fields, options: Options, error: boolean, join: Join): Summary {
  const scope = text(data.scope ?? args.scope);
  const meta = Object.hasOwn(broadcastScopes, scope) ? [broadcastScopes[scope]!] : [];
  if (options.isPartial && !error) return { tone: 'running', title: '正在广播', meta };
  const state = text(data.state);
  const status = Object.hasOwn(broadcastStates, state) ? broadcastStates[state as keyof typeof broadcastStates] : undefined;
  if (!status) return { tone: error ? 'error' : 'info', title: error ? '广播失败' : '没有广播回执', meta };

  const recipients = list(data.recipients), visible = options.expanded ? recipients : [];
  if (!options.expanded) {
    for (const failures of [true, false]) {
      for (const value of recipients) {
        if (visible.length === 4) break;
        if ((fields(value).outcome === 'failed') === failures) visible.push(value);
      }
    }
  }
  const body = visible.length ? text(args.message) : '';
  const blocks: CardBlock[] = [];
  for (const value of visible) {
    const recipient = fields(value), outcome = text(recipient.outcome);
    const status = label(recipientOutcomes, outcome);
    const reason = text(recipient.error);
    blocks.push({ kind: 'line', cell: join(text(recipient.address), body && status === outcome
      ? status.replaceAll(body, '［消息已隐藏］') : status), wrap: true });
    if (reason) blocks.push({ kind: 'line', cell: `原因：${body ? reason.replaceAll(body, '［消息已隐藏］') : reason}`, inset: 2, wrap: true });
  }
  if (visible.length < recipients.length) blocks.push(line(`另有 ${recipients.length - visible.length} 个收件人`));
  if (state === 'partial' || state === 'failed') blocks.push(line('可刷新成员目录，再单独联系未送达的成员。'));
  if (state === 'empty') blocks.push(line('可刷新成员目录，确认当前可联系的成员。'));
  return { ...status, meta, lines: [join(`送达 ${text(data.delivered)}`, `失败 ${text(data.failed)}`)], blocks };
}

function gitSummary(git: Fields) {
  const state = text(git.state);
  return state ? `${label(gitStates, state)}${state === 'committed' ? ` · ${text(git.commit)}` : ''}（Conductor 未独立核验）` : '';
}

function projectOverview(data: Fields, expanded: boolean, join: Join): Summary {
  const teams = list(data.teams);
  const visible = expanded ? teams : teams.slice(0, 4);
  const rows = visible.flatMap(item => {
    const team = fields(item), progress = fields(team.progress), launch = fields(team.coordinatorLaunch);
    const state = team.closed ? '已归档' : team.controlMode === 'stopped' ? '已停止' :
      team.controlMode === 'paused' ? '已暂停' : team.controlMode === 'stopping' ? '正在停止' :
        label(launchStates, text(launch.phase)) || '未确认在线';
    const blocked = list(team.executions).map(fields).filter(execution => execution.status === 'blocked');
    const conflicts = list(team.branchConflicts);
    const delivery = fields(team.delivery);
    return [
      heading(join(text(team.teamName ?? team.teamId), state)),
      ...[text(team.teamTask), expanded && team.teamName ? `工作区 ID：${text(team.teamId)}` : '',
        team.owned === false ? '只读记录 · 实时作业未核实' : '',
        text(launch.failure) && `启动失败：${text(launch.failure)}`,
        progress.reportId === undefined ? '' : join(`报告 #${text(progress.reportId)}`, text(progress.summary)),
        blocked.length ? `受阻：${blocked.slice(0, 3).map(item => text(item.name)).join(', ')}` : '',
        team.totalExecutions === undefined ? '' : `实际执行：${text(team.totalExecutions)} 项`,
        conflicts.length ? `分支冲突：${conflicts.length} 项` : '',
        ...deliveryLines(delivery, join),
        gitSummary(fields(team.reportedGit)),
        team.recovery ? `待恢复：/reconcile status ${text(team.teamName)}`.trimEnd() : '',
      ].filter(Boolean).map(value => line(value, 2)),
    ];
  });
  if (teams.length > visible.length) rows.push(line(`另有 ${teams.length - visible.length} 个团队`));
  if (expanded) rows.push(line('/team 查看团队详情；/workspace 列出工作区或预览清理'));
  return { title: data.continuation ? '详情需分页读取' : `${teams.length} 个团队`, tone: 'info',
    lines: [text(data.projectGoal), data.starting ? '正在准备团队工作区' : ''].filter(Boolean), blocks: rows };
}

function deliveryLines(delivery: Fields, join: Join): string[] {
  const count = (value: unknown) => Array.isArray(value) ? value.length : typeof value === 'number' ? value : undefined;
  const written = count(delivery.written), accepted = count(delivery.accepted), remaining = count(delivery.remaining), conflicts = count(delivery.conflicts);
  return [join(delivery.state ? label(deliveryTitles, text(delivery.state)) : '',
    written === undefined ? '' : `实际写入 ${written}`, accepted === undefined ? '' : `已确认 ${accepted}`,
    remaining === undefined ? '' : `未完成 ${remaining}`, conflicts === undefined ? '' : `冲突 ${conflicts}`)].filter(Boolean);
}

function deliverySummary(data: Fields, expanded: boolean, join: Join): Summary {
  const state = text(data.state);
  return { title: data.delivery === null ? '没有此团队交付回执' : label(deliveryTitles, state) || '真实工作树交付回执',
    tone: state === 'delivered' ? 'success' : state && state !== 'no_change' ? 'warning' : 'info',
    meta: [text(data.teamName), data.continuation ? '详情需分页读取' : ''],
    lines: [...deliveryLines({ ...data, state: undefined }, join), text(data.reason),
      state === 'recovery_required' ? `/reconcile status ${text(data.teamName)}`.trimEnd() : ''].filter(Boolean),
    blocks: [
      ...fileBlocks(list(data.written), 'applied', '实际写入', expanded),
      ...fileBlocks(list(data.accepted), 'accepted', '确认范围（含原已相符）', expanded),
      ...fileBlocks(list(data.remaining), 'pending', '尚未完成', expanded),
      ...conflictBlocks(list(data.conflicts), expanded),
      line('真实工作树交付不等于 Git 提交或 Git 验证。'),
    ],
  };
}

function conflictBlocks(conflicts: unknown[], expanded: boolean): CardBlock[] {
  const visible = expanded ? conflicts : conflicts.slice(0, 5);
  return [...(visible.length ? [heading('冲突证据'), ...changeBlocks(visible.map(value => {
    const conflict = fields(value);
    return { ...conflict, kind: 'conflict', conflictKind: conflict.kind };
  }), expanded).blocks] : []), ...(conflicts.length > visible.length ? [line(`另有 ${conflicts.length - visible.length} 项冲突`)] : [])];
}

function branchSummary(data: Fields, args: Fields, expanded: boolean, join: Join, work: 'main' | 'expert' | 'query'): Summary {
  const state = text(data.disposition ?? data.state);
  const save = fields(data.save), push = fields(data.push);
  const affected = list(data.paths);
  const savePaths = state === 'saved' && !list(save.paths).length ? affected : list(save.paths);
  const mergePaths = state === 'merged' && !list(push.paths).length ? affected : list(push.paths);
  return { title: work === 'main' && state === 'saved' ? '虚拟主线已保存' : label(branchTitles, state) || '分支操作回执',
    tone: state === 'conflict' || state === 'pending' || state === 'blocked' ? 'warning' : state === 'merged' || state === 'saved' ? 'success' : 'info',
    meta: [text(data.teamName)],
    lines: [text(data.reason), text(data.summary ?? args.summary),
      expanded && (push.head || save.head || data.head) ? join('虚拟版本', text(push.head ?? save.head ?? data.head)) : ''].filter(Boolean),
    blocks: [
      ...fileBlocks(savePaths, 'saved', work === 'main' ? '已保存到主线' : '已保存到专家分支', expanded),
      ...fileBlocks(mergePaths, 'applied', '已合入虚拟主线', expanded),
      ...conflictBlocks(list(push.conflicts ?? data.conflicts), expanded),
      ...evidenceBlocks('报告人陈述', data.evidence, expanded),
      line('此回执未写入真实工作树，也未改变 Git。'),
    ],
  };
}

function attemptSummary(execution: Fields, join: (...parts: string[]) => string) {
  const latest = execution.active ?? list(execution.history).at(-1);
  if (!latest) return [];
  const attempt = fields(latest);
  const source = fields(attempt.roleSource);
  const role = source.kind === 'task' ? '临时专家' : source.kind === 'agent' ? `OMP Agent ${text(source.name)}` : '';
  const goal = attempt.goalRevision === undefined ? '' : attempt.goalRevision === 0 ? '启动目标' : `目标 ${revision(attempt.goalRevision)}`;
  const pins = Object.entries(fields(attempt.conditionRevisions));
  return [join(execution.active ? '当前尝试' : '最近尝试', role, text(source.source), goal, attempt.stale ? '已过期' : ''),
    pins.length ? `条件版本：${pins.slice(0, 3).map(([id, rev]) => `${text(id)} ${revision(rev)}`).join(', ')}${pins.length > 3 ? ' …' : ''}` : ''].filter(Boolean);
}

function jobLines(activityValue: unknown, join: (...parts: string[]) => string, heading = '原生作业') {
  const activity = fields(activityValue);
  const counts = fields(activity.counts);
  const items = list(activity.items);
  const blockers = list(activity.blockers);
  if (!items.length && !activity.itemsOmitted && !blockers.length && !activity.blockersOmitted && !Object.keys(counts).length) return [];
  const lines = [join(`${heading}：准备 ${text(counts.preparing) || '未知'}`, `已入会 ${text(counts.admitted) || '未知'}`,
    `待取消 ${text(counts.cancelPending) || '未知'}`, `待清理 ${text(counts.cleaning) || '未知'}`)];
  const seen = new Set<unknown>();
  for (const entry of [...blockers.slice(0, 4), ...items.slice(0, 4)]) {
    const row = fields(entry);
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    if (seen.size > 4) break;
    const native = fields(row.native);
    const target = fields(row.cancelledJob ?? row.native);
    const cancelling = row.cancelPending ?? (row.cancelRequestedAt !== undefined &&
      target.endTime === undefined && list(row.outstanding).includes('native-job'));
    const phase = row.needsVerification ? '待核实' : row.phase === 'settled' ? '已结清'
      : cancelling ? '取消待确认' : row.phase === 'cleaning' ? '正在清理'
        : row.phase === 'admitted' ? '已确认入会' : row.phase === 'preparing' ? '准备中，尚未入会' : '受理待核实';
    const waiting = (row.phase === 'preparing' || row.phase === 'requested') && !cancelling && !row.needsVerification;
    lines.push(join(text(row.name ?? row.member), phase, text(target.status), text(row.stage),
      waiting ? typeof row.waitMs === 'number' ? `已记录等待 ${Math.floor(row.waitMs / 1000)} 秒` : '等待时长未知' : ''));
    if (row.cancelledJob) {
      lines.push(join('取消目标', text(target.id),
        target.generation === undefined ? '' : `代次 ${text(target.generation)}`, text(target.ownerId), text(target.status)));
      if (row.native) lines.push(join('原始作业', text(native.id),
        native.generation === undefined ? '' : `代次 ${text(native.generation)}`, text(native.ownerId), text(native.status)));
    }
    const reason = text(fields(row.blocker).reason);
    const next = text(row.next ?? fields(row.blocker).next);
    if (reason) lines.push(`阻塞：${reason}`);
    if (next) lines.push(`下一步：${next}`);
  }
  if (items.length > 4 || blockers.length > 4 || activity.itemsOmitted || activity.blockersOmitted) lines.push('另有原生作业或阻塞详情');
  return lines;
}

function overview(data: Fields, args: Fields, expanded: boolean, join: Join): Summary {
  const workspace = fields(data.workspace);
  if (data.state === 'project' || Array.isArray(data.teams)) return projectOverview(data, expanded, join);
  if (data.goal === '' && !data.workspace) return { tone: 'info', title: '尚未启动团队' };
  const tickets = list(data.tickets), executions = list(data.executions), tasks = list(data.ompTasks);
  const paused = data.paused || data.controlMode === 'paused';
  const goal = fields(data.goalPlan);
  const currentGoalRevision = goal.revision ?? data.goalRevision;
  const goalText = text(goal.text ?? data.goal);
  const lead = currentGoalRevision === undefined && (!data.workspace || !goalText) ? undefined :
    join(`当前目标${currentGoalRevision === undefined ? '' : ` ${revision(currentGoalRevision)}`}`, goalText);
  const lines: string[] = [];
  const activity = fields(data.jobActivity);
  const counts = fields(activity.counts);
  // The table already shows active experts. Reserve extra rows for jobs in
  // transition, blocked jobs and records that cannot be tied to an attempt.
  if (expanded || !executions.length || counts.preparing || counts.cancelPending || counts.cleaning ||
    list(activity.blockers).length || activity.blockersOmitted || activity.itemsOmitted ||
    list(activity.items).some(value => {
      const job = fields(value);
      return job.needsVerification || job.cancelledJob || job.blocker || (job.phase !== 'admitted' && job.phase !== 'settled');
    })) lines.push(...jobLines(activity, join));
  lines.push(...preview(tickets, ticket => {
    const id = text(ticket.id);
    return join(!expanded && id.length > 16 ? id.slice(0, 8) + '…' : id, label(recordStates, text(ticket.recordStatus)), text(ticket.title));
  }));
  if (executions.length) {
    const execution = fields(executions[0]);
    if (expanded || args.executionId || data.continuation || execution.status === 'stale' || fields(execution.active).stale) {
      lines.push(...attemptSummary(execution, join));
    }
  }
  let reportCount = 0;
  for (const execution of executions) {
    for (const entry of list(fields(execution).history)) {
      const attempt = fields(entry);
      if (!attempt.reportDetail) continue;
      lines.push(join('可读取历史原报告', data.continuation ? text(attempt.attemptId) : text(fields(execution).name)));
      if (++reportCount === 3) break;
    }
    if (reportCount === 3) break;
  }
  const handoff = list(data.handoffs).find(entry => fields(entry).reportDetail);
  if (handoff) lines.push(join('可读取交件原报告', text(fields(handoff).batchId)));
  if (tasks.length && (expanded || !executions.length || !fields(tasks[0]).executionId)) {
    const task = fields(tasks[0]);
    lines.push(join(`OMP 作业 ${tasks.length}`, text(task.member), task.stale ? '历史作业' : label(executionStates, text(task.status)),
      !task.stale && task.status === 'running' ? text(task.currentTool) : ''));
  }
  if (fields(data.completion).revision !== undefined) lines.push(`已登记目标完成 · ${revision(fields(data.completion).revision)}`);
  const git = fields(data.reportedGit);
  const reported = gitSummary(git);
  if (reported) lines.push(join(reported, git.goalRevision !== undefined && git.goalRevision !== currentGoalRevision ? '旧目标版本' : ''));
  const checks = list(data.requiredChecks);
  if (checks.length) lines.push(...preview(checks, check => join(`必需检查：${text(check.name)}`,
    check.scope === 'candidate' ? '最终输入' : '开发输入', label(checkStates, text(check.status)))));
  const report = fields(fields(data.supervision).current);
  const coordinator = text(data.teamName ?? workspace.teamName ?? fields(fields(data.members).coordinator).member ?? workspace.coordinatorMember);
  const experts = fields(data.members).experts;
  const launch = fields(workspace.coordinatorLaunch);
  const teamName = text(data.teamName ?? workspace.teamName ?? args.teamName);
  const meta = [data.continuation ? '详情需分页读取' : tickets.length ? `${tickets.length} 张工单` : '',
    report.id ? `报告 #${text(report.id)}` : ''];
  if (expanded && coordinator) lines.push(`协调者：${coordinator}`);
  if (data.liveJobEvidence === 'unverified') lines.push('只读记录 · 当前会话未核实此团队的实时作业');
  if (expanded && report.summary) lines.push(`最新报告：${text(report.summary)}`);
  if (launch.phase && (expanded || launch.phase !== 'admitted')) lines.push(`协调者启动：${label(launchStates, text(launch.phase))}`);
  if (launch.failure) lines.push(`启动失败：${text(launch.failure)}`);
  if (expanded && workspace.head) lines.push(`已保存主线：${text(workspace.head)}`);
  if (data.recovery || data.deliveryPending) lines.push(`有未结操作 · /reconcile status ${teamName}`.trimEnd());
  const conflicts = list(data.branchConflicts);
  if (conflicts.length) lines.push(`分支冲突：${conflicts.length} 项 · board_query conflicts`);
  lines.push(...deliveryLines(fields(data.delivery), join));
  return { tone: paused || conflicts.length || launch.failure ? 'warning' : 'info',
    title: data.closed ? '已归档' : paused ? '已暂停' : data.continuation ? '精简概览' :
      join(`${list(data.groups).length} 组`, Array.isArray(experts) ? `${experts.length} 名当前专家` : ''), meta, lead, lines,
    blocks: [...boardBlocks(data, args, expanded), ...conflictBlocks(conflicts, expanded)] };
}

function planSummary(data: Fields, args: Fields, expanded: boolean, join: Join): Summary {
  const plans = data.plan != null ? [fields(data.plan)] : list(data.plans).map(fields);
  const selected = plans.length === 1 && !args.all ? plans[0] : undefined;
  return { tone: 'info', title: selected?.revision !== undefined ? `计划 ${revision(selected.revision)}` :
    plans.length ? `${plans.length} 份计划` : data.continuation ? '计划概览' : '暂无计划',
    meta: [data.continuation ? '详情需分页读取' : ''],
    lines: selected?.historical ? [join('历史计划', text(selected.member),
      selected.runEpoch === 0 ? '轮次未知' : selected.runEpoch === undefined ? '' : `第 ${text(selected.runEpoch)} 轮`)] : [],
    blocks: planBlocks(plans, args, expanded) };
}

function checkSummary(data: Fields, join: (...parts: string[]) => string) {
  if (!Array.isArray(data.checks)) return [];
  return data.checks.length ? preview(data.checks, check => join(text(check.name), label(states, text(check.outcome)), text(check.candidateTree))) : ['未记录检查运行'];
}

function publicationLabel(result: Fields, state: string) {
  if (result.worktreeApplied === true) {
    if (state === 'published') return '文件已写入真实工作树';
    if (state === 'aborted_partial') return '部分文件写入真实工作树后中止';
  }
  if (state === 'no_change' && result.referencedBatchId) return '最终交件引用已落盘批次 · 未重新写入';
  if (result.shared === true) return '历史：已共享至虚拟主线';
  if (result.shared === false) return '历史：仅封存，未共享';
  return label(states, state);
}

function handoffBlocks(data: Fields, args: Fields, expanded: boolean, state: string): CardBlock[] {
  const rows: CardBlock[] = [];
  const summary = text(data.summary ?? args.summary);
  if (summary && !(state === 'blocked' && data.outcome === 'blocked')) rows.push(line(summary));
  const applied = data.worktreeApplied === true && (state === 'aborted_partial' || state === 'published');
  const status = applied ? state === 'aborted_partial' ? '已写入（批次中止）' : '已写入工作树' :
    data.shared === true ? '历史虚拟共享' : data.shared === false ? '历史封存' : '回执路径';
  rows.push(...fileBlocks(list(data.paths), applied ? 'applied' : state, status, expanded));
  const items = list(data.items), conflicts = list(data.conflicts);
  if (items.length) rows.push(heading('写入记录'), ...changeBlocks(items, expanded).blocks);
  if (conflicts.length) rows.push(heading('内容冲突'), ...changeBlocks(conflicts.map(value => ({ ...fields(value), kind: 'conflict' })), expanded).blocks);
  const sync = fields(data.synchronization);
  switch (sync.status) {
    case 'pending': rows.push(line(`工作区同步待确认${list(sync.groups).length ? `：${list(sync.groups).map(text).join(', ')}` : ''}`)); break;
    case 'synchronized': rows.push(line('工作区同步已确认')); break;
    case 'failed': rows.push(line(`工作区同步失败：${text(sync.reason ?? sync.code)}`)); break;
  }
  if (expanded || data.outcome === 'blocked' || args.outcome === 'blocked') {
    rows.push(...evidenceBlocks('交件说明中的证据', data.evidence ?? args.evidence, expanded));
  }
  return rows;
}

function recoverySummary(data: Fields, state: string, error: boolean, join: (...parts: string[]) => string): Summary {
  const owners = [['协调者', data.owner], ['Provider', data.providerOwner], ['恢复', data.recoveryOwner]].flatMap(([name, owner]) => {
    const observed = text(fields(owner).state);
    return observed ? [`${name}：${label(recoveryOwners, observed)}`] : [];
  });
  const reasons = [...list(data.blockers), ...list(data.restorationBlockers)].slice(0, 3)
    .map(blocker => text(typeof blocker === 'string' ? blocker : fields(blocker).reason)).filter(Boolean);
  const next = text(data.nextStep);
  const waiters = list(data.branches).flatMap(entry => {
    const branch = fields(entry);
    const count = fields(branch.resources).restoreWaiters;
    return count === undefined ? [] : [join(text(branch.groupId), `恢复等待者：${count === null ? '未知' : text(count)}`)];
  }).slice(0, 3);
  return { tone: error ? 'error' : ['owner_active', 'owner_unknown', 'recovery_required', 'blocked'].includes(state) ? 'warning' : 'info',
    title: join('恢复状态', label(recoveryStates, state)), meta: [data.runEpoch === undefined ? '' : `第 ${text(data.runEpoch)} 轮`,
      data.continuation ? '详情需分页读取' : ''],
    lines: [join(...owners), ...reasons.map(reason => `阻塞：${reason}`), ...waiters, next && `下一步：${next}`].filter(Boolean) };
}

function summarize(name: Tool, data: Fields, args: Fields, options: Options, error: boolean, message: string,
  join: Join): Summary {
  if (options.cancelled) return { tone: 'pending', title: '已取消' };
  if (name === 'team_broadcast') return broadcastSummary(data, args, options, error, join);
  const expanded = options.expanded;
  const failure = fields(data.failure);
  const state = text(data.disposition ?? data.state);
  if (!error && !options.isPartial) {
    if ((name === 'board' || name === 'board_query') && state === 'directory') return directorySummary(data, expanded, join);
    if ((name === 'project' && (args.action === 'deliver' || 'written' in data && 'remaining' in data)) ||
        (name === 'board_query' && args.action === 'delivery' && !('value' in data) && data.format !== 'json')) {
      return deliverySummary(data, expanded, join);
    }
    if (name === 'project' && (state === 'saved' || state === 'no_change' && (args.action === 'save' || 'paths' in data && 'head' in data))) {
      return branchSummary(data, args, expanded, join, 'main');
    }
    if (name === 'handoff' && (data.kind === 'files' || data.kind === 'report' ||
        state === 'report' || state === 'saved' || state === 'merged')) {
      return branchSummary(data, args, expanded, join, 'expert');
    }
  }
  if (state === 'main_unbound' || state === 'local_diagnostics') {
    const blocked = fields(data.blocker);
    const evidence = text(fields(data.evidence).path);
    const report = fields(data.reportIssue);
    const startup = state === 'main_unbound' ? startupGuidance(data.stage) : '';
    return { tone: state === 'main_unbound' || data.blocker ? 'warning' : 'info',
      title: state === 'main_unbound' ? '主会话尚未绑定' : '本地诊断',
      meta: [startup ? '' : text(data.stage), data.runEpoch === undefined ? '' : `第 ${text(data.runEpoch)} 轮`,
        data.mountGeneration === undefined ? '' : `挂载代数 ${text(data.mountGeneration)}`, data.continuation ? '详情需分页读取' : ''],
      lines: [
        text(blocked.reason) && `阻塞：${text(blocked.reason)}`,
        data.lastProgressAt === undefined ? '' : `最近进展：${typeof data.lastProgressAt === 'number' && Math.abs(data.lastProgressAt) <= 8.64e15
          ? new Date(data.lastProgressAt).toISOString() : '未知'}`,
        evidence && `本地证据：${evidence}`, report.available === false ? 'report_issue 不可用 · 没有上报'
          : report.sent === false ? '此查询没有上报' : '',
        startup || (text(data.nextStep) && `下一步：${text(data.nextStep)}`),
      ].filter(Boolean) };
  }
  if (name === 'board_query' && typeof fields(data.owner).state === 'string' && typeof data.nextStep === 'string') {
    return recoverySummary(data, state, error, join);
  }
  if (error || ['blocked', 'aborted', 'aborted_partial', 'failed', 'conflict', 'recovery_required', 'stale'].includes(state)) {
    const blocker = fields(list(failure.blockers ?? data.blockers)[0]);
    const code = text(failure.code ?? data.code);
    const reason = text(failure.reason ?? data.reason ?? blocker.reason ?? data.message) || message;
    const next = text(failure.nextAction ?? data.nextAction ?? list(data.nextActions)[0] ?? blocker.nextAction) ||
      (code === 'PLAN_REVISION_CHANGED' ? '先读取新计划，再更新对应步骤。' : '');
    const blockedReport = name === 'handoff' && state === 'blocked' && data.outcome === 'blocked' && data.state === 'succeeded' && !error;
    const title = blockedReport ? '阻塞报告已记录 · 未写入工作树' :
      name === 'handoff' ? publicationLabel(data, state) : state === 'accepted' ? '' : label(states, state);
    return { tone: blockedReport ? 'warning' : 'error', title: title || '执行失败',
      meta: [code, revision(data.revision)], lines: [reason || (blockedReport ? text(args.summary) : ''), next && `下一步：${next}`,
        data.restart && list(fields(data.restart).detailPath)[0] === 'report' ? '原报告已变化，请按新位置从头读取。' : '',
        state === 'aborted_partial' && !next ? '下一步：先查看 /reconcile status，核对已写入范围' : '',
        ...(expanded ? [] : checkSummary(data, join))].filter(Boolean),
      blocks: name === 'handoff' ? handoffBlocks(data, args, expanded, state) : undefined };
  }
  if (options.isPartial) return { tone: 'running', title: '执行中', meta: [message] };
  if (!Object.keys(data).length && message) return { tone: 'info', title: '工具结果', lines: [message] };
  if (name === 'board') return overview(data, args, expanded, join);
  if (name === 'team_todo') return planSummary(data, args, expanded, join);
  if (name === 'project') {
    const goal = fields(data.goalPlan), source = fields(data.source);
    const history = list(data.history);
    return { tone: ['initialization_required', 'baseline_unavailable'].includes(state) ? 'warning' : 'info',
      title: state === 'accepted' && args.action === 'update' ? '目标已更新' :
        state === 'accepted' && args.action === 'create' ? '目标已创建' : label(states, state) || (history.length ? '目标历史' : '已读取'),
      meta: [revision(goal.revision), text(data.targetRef).replace(/^refs\/heads\//, ''), text(data.head).slice(0, 10)],
      lines: [text(data.message ?? fields(data.baselineIssue).message), text(goal.text ?? data.goal),
        source.kind ? join('来源', text(source.kind), source.feedbackId === undefined ? '' : `#${text(source.feedbackId)}`) : '',
        ...preview(list(goal.conditions), condition => join(`条件 ${text(condition.id)} ${revision(condition.revision)}`,
          Array.isArray(condition.memberNames) ? condition.memberNames.map(text).join(', ') : '全体成员', text(condition.text))),
        fields(data.completion).revision !== undefined ? '目标完成记录不是 Git 交付结果' : '',
        data.historicalOriginal ? `历史启动目标：${text(data.historicalOriginal)}` : '',
        ...preview(history.toReversed(), item => join(revision(fields(item.goalPlan).revision), text(fields(item.source).kind),
          text(fields(item.goalPlan).text)))].filter(Boolean), blocks: projectBlocks(data, args, expanded) };
  }
  if (name === 'supervise') {
    const report = fields(data.report);
    const feedback = Array.isArray(report.feedback) ? report.feedback.toReversed() : report.feedback ? [report.feedback] : [];
    const next = text(report.next);
    return { title: report.id ? `报告 #${text(report.id)}` : '进度汇报', tone: 'info',
      meta: [text(data.teamName ?? report.coordinator), data.changedSinceReport ? '报告后有变更' : ''],
      lines: [text(report.summary), data.goalRevision === undefined ? '' : join(`当前目标 ${revision(data.goalRevision)}`, text(data.goal)),
        data.liveJobEvidence === 'unverified' ? '只读记录 · 当前会话未核实此团队的实时作业' : '',
        ...jobLines(data.jobActivity ?? report.jobActivity, join, data.jobActivity ? '当前原生作业' : '报告时的原生作业'),
        gitSummary(fields(report.git)), ...preview(feedback, item => join(
        item.decision === 'adjust' ? 'Main 建议（不阻塞）' : 'Main 确认已读', text(item.summary))),
        next ? `${data.changedSinceReport ? '报告时的下一步' : '下一步'}：${next}` : ''].filter(Boolean),
      blocks: reportBlocks(data, report, join, expanded) };
  }
  if (name === 'board_query') {
    if (data.reportAvailable === false) return { tone: 'warning', title: '无可读原报告' };
    if ('reportDetail' in data) return { tone: 'info', title: '可读取原报告' };
    if ('receipt' in data) {
      const receipt = fields(data.receipt);
      const result = fields(receipt.result);
      const disposition = text(result.disposition ?? result.state);
      const next = text(result.nextAction ?? list(result.nextActions)[0]);
      if (result.kind === 'files' || result.kind === 'report' || ['saved', 'merged', 'report'].includes(disposition)) {
        return branchSummary(result, args, expanded, join, 'expert');
      }
      return { tone: !data.receipt || ['recovery_required', 'aborted_partial', 'blocked'].includes(disposition) ? 'warning' : 'info',
        title: data.receipt ? '已记录回执' : '未找到回执',
        meta: [text(receipt.kind), label(states, text(receipt.state)), receipt.legacy ? '历史格式' : '', publicationLabel(result, disposition)],
        lines: [result.referencedBatchId ? `引用批次：${text(result.referencedBatchId)}` : '',
          text(result.reason ?? fields(result.failure).reason), next ? `下一步：${next}` : '', ...(expanded ? [] : checkSummary(result, join))].filter(Boolean),
        blocks: handoffBlocks(result, {}, expanded, disposition) };
    }
    if ('value' in data || data.format === 'json') {
      const original = args.action === 'report';
      const value = fields(data.value);
      const path = list(args.detailPath);
      const field = text(path[0]);
      if (!original && 'value' in data) {
        if (!path.length && Object.keys(value).some(key => [
          'teams', 'tickets', 'executions', 'jobActivity', 'plan', 'plans', 'roles', 'items', 'commitments', 'receipt', 'state',
          'operations', 'operation', 'conflicts',
        ].includes(key))) return summarize(name, value, args, options, false, '', join);
        if (args.action === 'directory' && path.length === 1 && field === 'teams') {
          return directorySummary({ teams: data.value }, expanded, join);
        }
        if (path.length === 1 && ['teams', 'groups', 'tickets', 'executions', 'roles', 'items', 'commitments', 'plans', 'plan',
          'receipt', 'jobActivity', 'operations', 'operation', 'conflicts'].includes(field)) {
          return summarize(name, { [field]: data.value }, args, options, false, '', join);
        }
      }
      if (original) return { tone: 'info', title: data.next ? '原报告分块' : '原报告已读取',
        meta: [data.next && !expanded ? `下一偏移 ${text(fields(data.next).detailOffset)}` : ''],
        lines: [text(value.summary ?? data.value)].filter(Boolean),
        blocks: evidenceBlocks('原报告证据（报告人陈述）', value.evidence, expanded) };
      return { tone: 'info', title: data.next ? '详情分块' : '详情已读取',
        meta: [data.next && !expanded ? `下一偏移 ${text(fields(data.next).detailOffset)}` : text(data.value)] };
    }
    if ('teams' in data || state === 'project' || 'tickets' in data || 'executions' in data || 'groups' in data || 'goal' in data ||
        'requiredChecks' in data || 'jobActivity' in data) {
      return overview(data, args, expanded, join);
    }
    if (Array.isArray(data.roles)) return { tone: 'info', title: 'OMP 角色定义',
      meta: [data.continuation ? '详情需分页读取' : `${data.roles.length} 个角色`],
      blocks: roleBlocks(data.roles, expanded) };
    const continued = list(fields(data.continuation).fields);
    if ('plan' in data || 'plans' in data || continued.some(key => key === 'plans' || key === 'plan')) return planSummary(data, args, expanded, join);
    const view = text(args.view ?? args.action);
    const meta = [text(data.teamName), data.continuation ? '详情需分页读取' : '',
      data.nextCursor != null ? `游标 ${text(data.nextCursor)}` : ''];
    if ('operation' in data) {
      return data.operation ? branchSummary(fields(data.operation), args, expanded, join, 'query') :
        { tone: 'info', title: '未找到分支合入回执', meta };
    }
    if (Array.isArray(data.operations)) {
      const operations = data.operations as unknown[];
      return { tone: 'info', title: '分支保存与合入回执', meta, blocks: operations.slice(0, expanded ? undefined : 4).flatMap(value => {
        const operation = fields(value);
        return [heading(join(text(operation.groupId), label(branchTitles, text(operation.state)))), line(text(operation.key)),
          ...fileBlocks(list(operation.paths), text(operation.state), '回执路径', expanded)];
      }) };
    }
    if (Array.isArray(data.conflicts)) {
      const conflicts = data.conflicts.flatMap(value => {
        const item = fields(value);
        return Array.isArray(item.conflicts) ? item.conflicts.map(conflict => ({ ...fields(conflict), groupId: item.groupId })) : [item];
      });
      return { tone: conflicts.length ? 'warning' : 'info', title: conflicts.length ? '虚拟分支冲突' : '未记录虚拟分支冲突',
        meta, blocks: conflictBlocks(conflicts, expanded) };
    }
    if (view === 'inputs' && data.mainRev) {
      return { tone: 'info', title: '虚拟主线与分支起点', meta,
        lines: [`主线 ${text(data.mainRev)}`, text(data.baselineId)], blocks: groupBlocks(fields(data.group)) };
    }
    if (Array.isArray(data.items) || ['changes', 'inputs', 'conflicts'].includes(view) && data.continuation) {
      const items = list(data.items);
      const { count, blocks } = changeBlocks(items, expanded);
      return { tone: view === 'conflicts' && items.length ? 'warning' : 'info',
        title: join(label(actions, view) || '协作记录', data.continuation ? '' : count ? `${count} 个路径` : `${items.length} 条记录`),
        meta, blocks };
    }
    if ('commitments' in data || args.action === 'history' || continued.includes('commitments')) {
      const items = list(data.commitments);
      return { tone: 'info', title: join('旧版承诺', data.total !== undefined ? `共 ${text(data.total)} 条` : data.continuation ? '' : `${items.length} 条`), meta,
        lines: preview(items, row => join(text(row.groupId), text(row.promiseId), text(row.output))),
        blocks: [line({ text: '历史承诺不是执行报告', style: 'dim' })] };
    }
    return { tone: 'info', title: data.continuation ? '精简概览' : '已读取', meta };
  }
  if (name === 'handoff') {
    const landed = state === 'published' && data.worktreeApplied === true;
    const title = state === 'no_change' && data.outcome !== 'ready' && !data.referencedBatchId && !list(data.selectedIds).length &&
      data.shared === undefined ? '交件报告已记录 · 未改变文件' : publicationLabel(data, state) || '交件回执';
    return { title, tone: landed ? 'success' : 'info', meta: [text(data.batchId), label(actions, text(data.outcome))],
      lines: [landed ? `${list(data.paths).length} 个路径 · 未改 Git 索引或引用` :
        data.shared === true ? '此回执未证明真实工作树写入' : '',
        data.referencedBatchId ? `引用批次：${text(data.referencedBatchId)}` : '',
        text(data.reason), ...(expanded ? [] : checkSummary(data, join))].filter(Boolean),
      blocks: handoffBlocks(data, args, expanded, state) };
  }
  if (name === 'ticket') {
    const ticket = fields(data.ticket);
    const title = args.action === 'create' ? '已创建' : args.action === 'revise' ? '已修订'
      : args.action === 'cancel' ? '已取消' : label(recordStates, text(ticket.recordStatus)) || '工单记录';
    return { tone: ticket.recordStatus === 'blocked' ? 'warning' : 'info', title,
      meta: [revision(ticket.recordRev)], lines: [text(ticket.title)].filter(Boolean),
      blocks: [
        ...ticketBlocks(ticket),
        ...(args.expectedRecordRev !== undefined && ticket.recordRev !== undefined ?
          [line(`记录版本：${revision(args.expectedRecordRev)} 至 ${revision(ticket.recordRev)}`)] : []),
      ] };
  }
  const group = fields(data.group);
  const title = state === 'accepted' && args.action === 'create' ? '分组已创建' :
    state === 'accepted' && args.action === 'revise' ? '分组已修订' :
      state === 'accepted' && args.action === 'resume' ? '分组已恢复' : label(states, text(group.state ?? state)) || '已读取';
  return { tone: group.state === 'paused' ? 'warning' : 'info', title,
    meta: [revision(group.planRev)], blocks: [
      ...groupBlocks(group),
      ...(args.planRev !== undefined && group.planRev !== undefined ?
        [line(`计划版本：${revision(args.planRev)} 至 ${revision(group.planRev)}`)] : []),
      ...(args.action === 'create' || args.action === 'revise' ?
        [line({ text: '成员配置不代表实际入会', style: 'dim' })] : []),
    ] };
}

function cardHeader(name: Tool, args: Fields, data: Fields | undefined, summary: Summary, theme: CardTheme, width: number) {
  const [icon, title] = tools[name];
  const { symbols } = theme;
  const label = theme.style('strong accent', glyphText(symbols.icon(icon), title));
  const sep = symbols.symbol('sep.dot') || '  ';
  const parts = callParts(name, args, data).filter((part, index) => part && (index !== 0 || !summary.title.startsWith(part)));
  const subject = parts.length ? label + '  ' + theme.style('muted', parts.join(sep)) : label;
  const meta = summary.meta?.filter(part => part && !parts.includes(part)).join(sep);
  const tone = summary.tone === 'info' || summary.tone === 'running' ? 'accent' : summary.tone === 'pending' ? 'muted' : summary.tone;
  const mark = symbols.symbol(summary.tone === 'pending' && summary.title === '已取消' ? 'status.shadowed' : `status.${summary.tone}`);
  const status = theme.style(tone, glyphText(mark, summary.title));
  const progress = summary.blocks?.[0];
  let end = status;
  if (progress?.kind === 'progress') {
    end += '  ' + progressMeter(theme, progress.done, progress.total, width - visibleWidth(subject) - visibleWidth(end) - 4);
  }
  if (meta) end += '  ' + theme.style('muted', meta);
  const available = width - visibleWidth(end);
  if (available >= visibleWidth(subject) + 2) return [padTo(subject, available) + end];
  const rows = [truncate(subject, width, symbols.ellipsis)];
  for (const part of wrap(end, Math.max(2, width))) rows.push(truncate(part, width, symbols.ellipsis));
  return rows;
}

export function toolDisplay(name: Tool) {
  return {
    mergeCallAndResult: true,
    renderCall(args: unknown, options: Options, theme: CardTheme): ExtensionRows {
      const summary: Summary = options.cancelled ? { tone: 'pending', title: '已取消' } : { tone: 'running', title: '调用中' };
      return { render(width) {
        if (width <= 0) return [];
        const rows = cardHeader(name, fields(args), undefined, summary, theme, width);
        if (!options.cancelled) rows.push(theme.style('dim', truncate(`正在等待 ${name} 返回结果。`, width, theme.symbols.ellipsis)));
        return rows;
      } };
    },
    renderResult(result: ToolResult, options: Options, theme: CardTheme, args?: unknown): ExtensionRows {
      const join = (...parts: string[]) => parts.filter(Boolean).join(theme.symbols.symbol('sep.dot') || '  ');
      const firstText = result.content.findIndex(block => block.type === 'text');
      const content = result.content[firstText]?.text ?? '';
      const objectText = /^\s*\{/.test(content);
      let data = fields(result.details);
      let structured = Object.keys(data).length > 0;
      let wireIndex = structured && objectText ? firstText : -1;
      if (!structured && objectText) {
        try {
          const parsed: unknown = JSON.parse(content);
          data = fields(parsed);
          structured = true;
          wireIndex = firstText;
        } catch { /* An incomplete stream is still text when expanded. */ }
      }
      const messageBlock = name === 'team_broadcast' ? undefined : result.content.find((block, i) => block.type === 'text' && i !== wireIndex);
      const message = clean((!structured && objectText && options.isPartial ? '' : messageBlock?.text ?? '').slice(0, 1024));
      const request = fields(args);
      const summary = summarize(name, data, request, options, !!result.isError, message, join);
      const settled = !options.cancelled && !options.isPartial && name !== 'team_broadcast';
      const expanded = options.expanded && settled;
      const details = expanded ? detailBlocks(name, request, data) : [];
      const hint = settled && !expanded && (data.reportDetail || data.restart || data.continuation || data.version ||
        data.plan || data.evidence || list(data.checks).length || fields(data.report).evidence || list(data.executions).length ||
        data.state === 'directory' || data.state === 'project' || data.goalPlan || list(data.items).length);
      if (expanded) {
        for (const [index, block] of result.content.entries()) {
          if (index === wireIndex || block.type !== 'text' || !block.text) continue;
          const value = safeText(block.text);
          if (value.length <= 1024 && summary.lines?.includes(clean(value))) continue;
          for (const paragraph of value.split('\n')) details.push(line(paragraph));
        }
      }
      return { render(width) {
        if (width <= 0) return [];
        const rows = cardHeader(name, request, data, summary, theme, width);
        const body = summary.blocks;
        const lines = summary.lines ?? [];
        const board = (name === 'board' || name === 'board_query') && body?.[0]?.kind === 'table';
        const paintText = (value: string, first: boolean) => {
          const quote = name === 'supervise' && first && !result.isError;
          const prefix = quote ? theme.style('dim', `${theme.symbols.box.vertical} `) : '';
          const valueWidth = Math.max(2, width - visibleWidth(prefix));
          const content = summary.tone === 'error' && first ? theme.style('error strong', value) :
            value.startsWith('下一步：') ? theme.style('accent', value) : value;
          if (options.expanded || quote || summary.tone === 'error') {
            for (const part of wrap(content, valueWidth)) rows.push(truncate(prefix + part, width, theme.symbols.ellipsis));
          } else rows.push(truncate(content, width, theme.symbols.ellipsis));
        };
        if (summary.lead) paintText(summary.lead, true);
        if (board) paintBlocks(body, rows, theme, width, options.expanded);
        for (let i = 0; i < lines.length; i++) paintText(lines[i]!, i === 0);
        if (body && !board) paintBlocks(body, rows, theme, width, options.expanded, body[0]?.kind === 'progress' ? 1 : 0);
        if (hint) {
          const action = data.reportDetail ? '原报告读取位置' : '详情';
          rows.push(truncate(theme.style('muted', glyphText(theme.symbols.symbol('nav.expand'),
            `展开${action}  ${expandKeyLabel(currentTheme())}`)), width, theme.symbols.ellipsis));
        }
        if (details.length) {
          rows.push(truncate(theme.style('muted', glyphText(theme.symbols.symbol('nav.collapse'),
            summary.tone === 'error' ? '处理建议与依据' : '详情')), width, theme.symbols.ellipsis));
          paintBlocks(details, rows, theme, width, true);
        }
        return rows;
      } };
    },
  };
}
