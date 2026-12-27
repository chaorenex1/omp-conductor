import type { ToolResult } from '@oh-my-pi/pi-coding-agent/ui/tools/contract';
import type { ExtensionRows, ExtensionTheme } from '@oh-my-pi/pi-coding-agent';
import { truncate, wrap } from '@oh-my-pi/pi-tui/text/width';
import { clean, safeText } from './text.ts';

const tools = {
  board: ['icon.list', '团队看板'], board_query: ['icon.search', '看板查询'], team_todo: ['tool.todo', '团队待办'],
  project: ['tool.goal', '项目'], group: ['icon.branch', '分组'], ticket: ['icon.tag', '工单'], handoff: ['cmd.handoff', '交件'],
  supervise: ['tool.review', '进度汇报'],
} as const;
type Tool = keyof typeof tools;
export const teamToolNames = Object.keys(tools) as Tool[];
type Theme = Pick<ExtensionTheme, 'style' | 'symbols'>;
type Options = { expanded: boolean; isPartial: boolean; cancelled?: boolean };
type Fields = Record<string, unknown>;
interface Summary {
  tone: 'success' | 'error' | 'warning' | 'info' | 'running' | 'pending';
  title: string;
  meta?: string[];
  lines?: string[];
}

const actions: Record<string, string> = {
  create: '创建', revise: '修订', cancel: '取消', status: '状态', pause: '暂停', resume: '恢复', discard: '废弃',
  baseline: '查看起点', update: '更新目标', complete: '登记目标完成', history: '查看历史', changes: '变更', inputs: '输入',
  conflicts: '内容冲突', receipt: '回执', ready: '中间交件', submit: '最终交件', blocked: '报告阻塞', view: '查看',
  plans: '团队计划', plan: '计划', roles: 'OMP 角色', inspect: '查看报告与证据', report: '发布报告',
};
const planActions: Record<string, string> = {
  view: '查看', init: '建表', append: '追加', start: '开始', done: '完成', rm: '移除', abandon: '撤销',
};
const recordStates: Record<string, string> = {
  pending: '待办', in_progress: '执行中', blocked: '阻塞', completed: '完成', cancelled: '取消',
};
const states: Record<string, string> = {
  accepted: '已受理', prepared: '基线已就绪', initialization_required: '需要初始化',
  baseline_unavailable: '无启动基线', uncreated: '目标未登记', current: '当前目标', completed: '已登记目标完成',
  planning: '规划中', active: '活跃', running: '执行中', draining: '正在排空', paused: '已暂停', discarded: '已退役',
  done: '实际工作已完成', cancelled: '已取消',
  recovery_required: '需要恢复', conflict: '存在冲突', succeeded: '操作成功', failed: '失败', blocked: '阻塞', stale: '证据已过期',
  aborted: '已中止', aborted_partial: '部分应用后中止', passed: '检查通过', published: '已记录发布',
  no_change: '未改变工作树文件', reserved: '尚未启动', starting: '尚未确认启动', unknown: '启动结果未知',
};
const gitStates: Record<string, string> = {
  committed: '报告已本地提交', no_change: '报告无净变更', not_committed: '报告按用户要求未提交', blocked: '报告 Git 交付受阻',
};
const checkStates: Record<string, string> = {
  missing_definition: '缺少绑定的检查定义', missing_evidence: '未记录检查证据',
  historical_evidence_only: '仅有历史检查证据', evidence_recorded: '已记录快照证据',
};

function fields(value: unknown): Fields {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
}
function list(value: unknown): unknown[] { return Array.isArray(value) ? value : []; }
function text(value: unknown): string {
  return typeof value === 'string' ? clean(value) : typeof value === 'number' ? String(value) : '';
}
function label(table: Record<string, string>, key: string) { return Object.hasOwn(table, key) ? table[key]! : key; }
const revision = (value: unknown) => value === undefined ? '' : `r${text(value)}`;

function callParts(name: Tool, a: Fields) {
  const action = label(actions, text(a.action));
  switch (name) {
    case 'supervise': return [a.action === 'feedback' ? a.decision === 'confirm' ? 'Main 确认已读' : 'Main 建议（不阻塞）' : action,
      a.reportId ? `#${text(a.reportId)}` : '', text(a.summary)];
    case 'board': return [text(a.groupId), text(a.executionId), text(a.id)];
    case 'team_todo': return [label(planActions, text(a.op) || 'view'), a.all ? '全队' : text(a.member), text(a.groupId),
      text(a.executionId), text(a.id), revision(a.revision), text(a.phase ?? a.itemId)];
    case 'board_query': return [a.view ? label(actions, text(a.view)) : action, text(a.groupId), text(a.executionId), text(a.id), text(a.key),
      Array.isArray(a.detailPath) ? a.detailPath.map(text).join('.') || '完整详情' : '', a.cursor !== undefined ? `#${text(a.cursor)}` : ''];
    case 'project': return [action, revision(a.revision), text(a.source), text(a.text)];
    case 'group': return [action, text(a.groupId ?? a.name), revision(a.planRev)];
    case 'ticket': return [action, text(a.id), revision(a.expectedRecordRev), label(recordStates, text(a.status)), text(fields(a.spec).title)];
    case 'handoff': return [label(actions, text(a.outcome)), text(a.summary)];
  }
}

function preview(items: unknown[], describe: (item: Fields) => string) {
  const rows = items.slice(0, 3).map(item => describe(fields(item)));
  if (items.length > rows.length) rows.push(`另有 ${items.length - rows.length} 条`);
  return rows;
}

function gitSummary(git: Fields) {
  const state = text(git.state);
  return state ? `${label(gitStates, state)}${state === 'committed' ? ` · ${text(git.commit)}` : ''}（Conductor 未独立核验）` : '';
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

function overview(data: Fields, join: (...parts: string[]) => string): Summary {
  const workspace = fields(data.workspace);
  if (data.goal === '' && !data.workspace) return { tone: 'info', title: '尚未启动团队' };
  const tickets = list(data.tickets), executions = list(data.executions), tasks = list(data.ompTasks);
  const paused = data.paused || data.controlMode === 'paused';
  const goal = fields(data.goalPlan);
  const currentGoalRevision = goal.revision ?? data.goalRevision;
  const lines = currentGoalRevision === undefined ? [] : [join(`当前目标 ${revision(currentGoalRevision)}`, text(goal.text ?? data.goal))];
  lines.push(...preview(tickets, ticket => join(text(ticket.id), label(recordStates, text(ticket.recordStatus)), text(ticket.title))));
  if (executions.length) {
    const execution = fields(executions[0]);
    const executionState = text(execution.status);
    lines.push(join(`实际执行 ${executions.length}`, text(execution.name ?? execution.executionId),
      executionState === 'accepted' ? '原生任务已受理，尚未确认入会' : label(states, executionState)), ...attemptSummary(execution, join));
  }
  if (tasks.length) {
    const task = fields(tasks[0]);
    lines.push(join(`OMP 作业 ${tasks.length}`, text(task.member), label(states, text(task.status)), text(task.currentTool)));
  }
  if (fields(data.completion).revision !== undefined) lines.push(`已登记目标完成 · ${revision(fields(data.completion).revision)}`);
  const git = fields(data.reportedGit);
  const reported = gitSummary(git);
  if (reported) lines.push(join(reported, git.goalRevision !== undefined && git.goalRevision !== currentGoalRevision ? '旧目标版本' : ''));
  const checks = list(data.requiredChecks);
  if (checks.length) lines.push(...preview(checks, check => join(`必需检查：${text(check.name)}`,
    check.scope === 'candidate' ? '最终输入' : '开发输入', label(checkStates, text(check.status)))));
  const report = fields(fields(data.supervision).current);
  const meta = [data.continuation ? '详情需分页读取' : `${tickets.length} 张工单`, report.id ? `报告 #${text(report.id)}` : '',
    workspace.mode ? (workspace.mode === 'isolated' ? '隔离' : '本地') : ''];
  return { tone: paused ? 'warning' : 'info', title: data.closed ? '已归档' : paused ? '已暂停' : data.continuation ? '精简概览' : `${list(data.groups).length} 组`, meta, lines };
}

function planSummary(data: Fields, join: (...parts: string[]) => string): Summary {
  const plan = fields(data.plan);
  const plans = plan.revision === undefined ? list(data.plans) : [plan];
  return { tone: 'info', title: plan.revision !== undefined ? `计划 ${revision(plan.revision)}` :
    plans.length ? `${plans.length} 份计划` : data.continuation ? '计划概览' : '暂无计划',
  meta: [data.continuation ? '详情需分页读取' : ''],
  lines: preview(plans, item => join(item.historical ? '历史' : '当前', revision(item.revision), text(item.member), text(item.executionId ?? item.ticket),
    item.runEpoch === 0 ? '轮次未知' : item.runEpoch === undefined ? '' : `轮次 ${text(item.runEpoch)}`)) };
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

function summarize(name: Tool, data: Fields, options: Options, error: boolean, message: string,
  join: (...parts: string[]) => string): Summary {
  if (options.cancelled) return { tone: 'pending', title: '已取消' };
  const failure = fields(data.failure);
  const state = text(data.disposition ?? data.state);
  if (error || ['blocked', 'aborted', 'aborted_partial', 'failed', 'conflict', 'recovery_required', 'stale'].includes(state)) {
    const blocker = fields(list(failure.blockers ?? data.blockers)[0]);
    const reason = text(failure.reason ?? data.reason ?? blocker.reason ?? data.message) || message;
    const next = text(failure.nextAction ?? data.nextAction ?? list(data.nextActions)[0] ?? blocker.nextAction);
    return { tone: 'error', title: (name === 'handoff' ? publicationLabel(data, state) : label(states, state)) || '执行失败',
      meta: [text(failure.code ?? data.code)], lines: [reason, next && `下一步：${next}`, ...checkSummary(data, join)].filter(Boolean) };
  }
  if (options.isPartial) return { tone: 'running', title: '执行中', meta: [message] };
  if (name === 'board') return overview(data, join);
  if (name === 'team_todo') return planSummary(data, join);
  if (name === 'project') {
    const goal = fields(data.goalPlan), source = fields(data.source);
    const history = list(data.history);
    return { tone: ['initialization_required', 'baseline_unavailable'].includes(state) ? 'warning' : 'info',
      title: label(states, state) || (history.length ? '目标历史' : '已读取'),
      meta: [revision(goal.revision), text(data.targetRef).replace(/^refs\/heads\//, ''), text(data.head).slice(0, 10)],
      lines: [text(data.message ?? fields(data.baselineIssue).message), text(goal.text ?? data.goal),
        source.kind ? join('来源', text(source.kind), source.feedbackId === undefined ? '' : `#${text(source.feedbackId)}`) : '',
        ...preview(list(goal.conditions), condition => join(`条件 ${text(condition.id)} ${revision(condition.revision)}`,
          Array.isArray(condition.memberNames) ? condition.memberNames.map(text).join(', ') : '全体成员', text(condition.text))),
        fields(data.completion).revision !== undefined ? '目标完成记录不是 Git 交付结果' : '',
        data.historicalOriginal ? `历史启动目标：${text(data.historicalOriginal)}` : '',
        ...preview(history, item => join(revision(fields(item.goalPlan).revision), text(fields(item.source).kind), text(fields(item.goalPlan).text)))].filter(Boolean) };
  }
  if (name === 'supervise') {
    const report = fields(data.report);
    const feedback = Array.isArray(report.feedback) ? report.feedback.toReversed() : report.feedback ? [report.feedback] : [];
    return { title: report.id ? `报告 #${text(report.id)}` : '进度汇报', tone: 'info',
      meta: [text(report.coordinator), data.changedSinceReport ? '报告后有变更' : ''],
      lines: [text(report.summary), data.goalRevision === undefined ? '' : join(`当前目标 ${revision(data.goalRevision)}`, text(data.goal)),
        gitSummary(fields(report.git)), ...preview(feedback, item => join(
        item.decision === 'adjust' ? 'Main 建议（不阻塞）' : 'Main 确认已读', text(item.summary))), text(report.next)].filter(Boolean) };
  }
  if (name === 'board_query') {
    if ('receipt' in data) {
      const receipt = fields(data.receipt);
      const result = fields(receipt.result);
      return { tone: data.receipt ? 'info' : 'warning', title: data.receipt ? '已记录回执' : '未找到回执',
        meta: [text(receipt.kind), label(states, text(receipt.state)), receipt.legacy ? '历史格式' : '',
          publicationLabel(result, text(result.disposition ?? result.state))],
        lines: result.referencedBatchId ? [`引用批次：${text(result.referencedBatchId)}`] : undefined };
    }
    if ('value' in data || data.format === 'json') return { tone: 'info', title: data.next ? '详情分块' : '详情已读取',
      meta: [data.next ? `下一偏移 ${text(fields(data.next).detailOffset)}` : text(data.value), text(data.version).slice(0, 10)] };
    if ('tickets' in data || 'executions' in data || 'goal' in data || 'requiredChecks' in data) return overview(data, join);
    if (Array.isArray(data.roles)) return { tone: 'info', title: 'OMP 角色定义',
      lines: preview(data.roles, role => join(text(role.name), text(role.source),
        Array.isArray(role.tools) ? `声明工具：${role.tools.map(text).join(', ') || '无'}` : '使用 OMP 默认工具')) };
    if ('plan' in data || 'plans' in data || list(fields(data.continuation).fields).some(key => key === 'plans' || key === 'plan')) return planSummary(data, join);
    if (data.continuation) return { tone: 'info', title: '精简概览', meta: ['详情需分页读取'] };
    const items = list(data.items ?? data.commitments);
    return { tone: 'info', title: `${items.length} 条记录`, meta: [data.nextCursor != null ? `游标 ${text(data.nextCursor)}` : ''],
      lines: preview(items, row => join(text(row.seq), text(row.groupId), text(row.kind), text(row.summary))) };
  }
  if (name === 'handoff') {
    const landed = state === 'published' && data.worktreeApplied === true;
    const title = state === 'no_change' && !data.referencedBatchId && !list(data.selectedIds).length ? '交件报告已记录 · 未改变文件' :
      publicationLabel(data, state) || '交件回执';
    return { title, tone: landed ? 'success' : 'info', meta: [text(data.batchId), label(actions, text(data.outcome))],
      lines: [landed ? `${list(data.paths).length} 个路径 · 未改 Git 索引或引用` :
        data.shared === true ? '此回执未证明真实工作树写入' : '',
        data.referencedBatchId ? `引用批次：${text(data.referencedBatchId)}` : '', ...checkSummary(data, join)].filter(Boolean) };
  }
  if (name === 'ticket') {
    const ticket = fields(data.ticket);
    return { tone: 'info', title: '工单记录', meta: [text(data.id ?? ticket.id),
      join(label(recordStates, text(ticket.recordStatus)), revision(ticket.recordRev))], lines: [text(ticket.title)].filter(Boolean) };
  }
  const group = fields(data.group);
  return { tone: 'info', title: label(states, state || text(group.state)) || '已读取',
    meta: [text(group.groupId ?? data.groupId), revision(group.planRev)] };
}

// Expanded views decode only the public tool result, including older text-only transcript entries.
function detailRows(value: unknown, theme: Theme, width: number, rows: string[], depth = 0) {
  const indent = ' '.repeat(Math.min(depth * 2 + 2, Math.floor(width / 3)));
  const available = Math.max(2, width - indent.length);
  for (const [key, item] of Object.entries(Array.isArray(value) ? value : fields(value))) {
    if (item === undefined) continue;
    const prefix = theme.style('muted', `${clean(key)}: `);
    const array = Array.isArray(item);
    const nested = item !== null && typeof item === 'object';
    const inline = array && item.every(v => typeof v === 'string' || typeof v === 'number');
    const body = inline ? item.map(text).join(', ') || '[]' : nested ? array ? `[${item.length}]` : '' : safeText(String(item));
    for (const line of wrap(prefix + body, available)) rows.push(truncate(indent + line, width));
    if (nested && !inline) detailRows(item, theme, width, rows, depth + 1);
  }
}

export function toolDisplay(name: Tool) {
  const [icon, title] = tools[name];
  return {
    renderCall(args: unknown, options: Options, theme: Theme): ExtensionRows {
      const parts = callParts(name, fields(args)).filter(Boolean);
      const glyph = theme.symbols.icon(icon) || (name === 'board' ? '[=]' : '->');
      const head = theme.style('strong accent', `${glyph} ${title}`);
      const target = parts.join(theme.symbols.symbol('sep.dot'));
      const line = target ? `${head}  ${theme.style('muted', target)}` : head;
      return { render(width) {
        const rows = [truncate(line, width)];
        if (options.expanded) detailRows(args, theme, width, rows);
        return rows;
      } };
    },
    renderResult(result: ToolResult, options: Options, theme: Theme): ExtensionRows {
      const join = (...parts: string[]) => parts.filter(Boolean).join(theme.symbols.symbol('sep.dot'));
      const content = result.content.find(block => block.type === 'text')?.text ?? '';
      let data = fields(result.details);
      if (!Object.keys(data).length && content.startsWith('{')) {
        try { data = fields(JSON.parse(content)); } catch { /* An incomplete stream is still text. */ }
      }
      const structured = Object.keys(data).length > 0;
      const message = !structured || result.isError || options.isPartial ? clean(content.slice(0, 1024)) : '';
      const summary = summarize(name, data, options, !!result.isError, message, join);
      const tone = summary.tone === 'info' || summary.tone === 'running' ? 'accent' : summary.tone === 'pending' ? 'muted' : summary.tone;
      const status = theme.style(tone, `${theme.symbols.symbol(`status.${summary.tone}`)} ${summary.title}`);
      const meta = join(...(summary.meta ?? []));
      const lines = summary.lines ?? [];
      return { render(width) {
        const rows = [truncate(meta ? `${status}  ${theme.style('muted', meta)}` : status, width)];
        if (options.expanded) {
          if (!structured) {
            for (const block of result.content) if (block.type === 'text' && block.text) {
              for (const line of wrap(safeText(block.text), Math.max(2, width))) rows.push(truncate(line, width));
            }
          } else detailRows(data, theme, width, rows);
        } else {
          for (let i = 0; i < lines.length; i++) {
            const branch = theme.symbols.symbol(i === lines.length - 1 ? 'tree.last' : 'tree.branch');
            rows.push(truncate(`${theme.style('dim', branch)} ${lines[i]}`, width));
          }
        }
        return rows;
      } };
    },
  };
}
