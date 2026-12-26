import type { ToolResult } from '@oh-my-pi/pi-coding-agent/ui/tools/contract';
import type { ExtensionRows, ExtensionTheme } from '@oh-my-pi/pi-coding-agent';
import { truncate, wrap } from '@oh-my-pi/pi-tui/text/width';
import { clean, safeText, statusLabel } from './text.ts';

const tools = {
  board: ['icon.list', '团队看板'], board_query: ['icon.search', '看板查询'], team_todo: ['tool.todo', '团队待办'],
  task: ['tool.task', '团队调度'], project: ['tool.goal', '项目'], group: ['icon.branch', '分组'],
  ticket: ['icon.tag', '工单'], handoff: ['cmd.handoff', '交接'], review_check: ['tool.review', '验收检查'],
  supervise: ['tool.review', '进度监督'],
} as const;
type Tool = keyof typeof tools;
export const teamToolNames = Object.keys(tools) as Tool[];
type Theme = Pick<ExtensionTheme, 'style' | 'symbols'>;
type Options = { expanded: boolean; isPartial: boolean; cancelled?: boolean };
type Fields = Record<string, unknown>;
type Tone = 'success' | 'error' | 'warning' | 'info' | 'running' | 'pending';
const actions: Record<string, string> = {
  create: '创建', revise: '修订', cancel: '取消', unblock: '解除阻塞', diagnose: '诊断', prepare: '准备基线',
  analyze: '分析', status: '状态', finish: '交付', reconcile: '核对恢复状态', decide: '决策', pause: '暂停', resume: '恢复',
  discard: '废弃', submit: '提交', review: '申请审阅', propose: '提议', confirm: '确认', resolve: '解决冲突',
  reassign: '改派', consume: '接收产出', withdraw: '撤回产出', transfer: '转移承诺', confirmChanges: '确认变更',
  alternatives: '登记方案', choose: '选择方案', retireFailedDrafts: '清退草稿', rework: '返工', escalate: '升级处理',
  ack: '确认已读', changes: '变更', diff: '差异', inputs: '输入', disputes: '争议', receipt: '回执',
  ready: '发布批次', blocked: '报告阻塞', pass: '通过', reject: '驳回', view: '',
};
const states: Record<string, string> = {
  ...statusLabel, accepted: '已受理', prepared: '基线已就绪', committed: '已提交到本地 Git', no_change: '无变更',
  recovery_required: '需要恢复', clear: '无需恢复', conflict: '存在冲突', succeeded: '操作成功', failed: '失败',
  aborted: '已中止', sealed: '已封存', published: '已写入工作树', verified: '已验证', stale: '已过期',
  pass: '审阅通过', passed: '审阅通过', reject: '审阅驳回', rejected: '审阅驳回', completed: '已完成',
  checking: '等待审阅', freezing: '冻结中', active: '执行中', refused: '启动被拒绝',
};

function fields(value: unknown): Fields {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
}
function list(value: unknown): unknown[] { return Array.isArray(value) ? value : []; }
function text(value: unknown): string {
  return typeof value === 'string' ? clean(value) : typeof value === 'number' ? String(value) : '';
}
function label(table: Record<string, string>, key: string) { return Object.hasOwn(table, key) ? table[key]! : key; }

function callParts(name: Tool, a: Fields) {
  const action = label(actions, text(a.action));
  switch (name) {
    case 'task': return a.resume ? ['恢复协调者', text(a.name)] : a.auto ? ['自动派工'] : Array.isArray(a.ids)
      ? ['派发', a.ids.map(text).join(', ')] : ['启动协调者', text(a.name), text(a.goal)];
    case 'supervise': return [label({ inspect: '调查', feedback: '反馈', resolve: '回复纠偏', report: '报告' }, text(a.action)),
      a.reportId ? `#${text(a.reportId)}` : '', text(a.summary)];
    case 'board': case 'team_todo': return [text(a.groupId ?? a.group), text(a.id ?? a.ticket), text(a.member)];
    case 'board_query': return [a.view ? label(actions, text(a.view)) : action, text(a.groupId), text(a.id), text(a.key),
      Array.isArray(a.detailPath) ? a.detailPath.map(text).join('.') || '完整详情' : '', a.cursor !== undefined ? `#${text(a.cursor)}` : ''];
    case 'project': return [action, text(a.ticketId ?? a.id ?? a.message ?? fields(a.goal).text)];
    case 'group': return [action, text(a.groupId ?? a.name), text(a.ticketId ?? a.issueId ?? a.conflictId)];
    case 'ticket': return [action, text(a.id ?? fields(a.spec).groupId), text(fields(a.spec).name), text(fields(a.spec).title)];
    case 'handoff': return [label(actions, text(a.outcome)), text(a.summary)];
    case 'review_check': return [text(a.check)];
  }
}

interface Summary { tone: Tone; title: string; meta?: string[]; lines?: string[] }

function preview(items: unknown[], describe: (item: Fields) => string) {
  const rows = items.slice(0, 3).map(item => describe(fields(item)));
  if (items.length > rows.length) rows.push(`另有 ${items.length - rows.length} 条`);
  return rows;
}

function reportLabel(report: Fields) {
  const status = label({ pending: '待调查', adjust: '待纠偏', confirmed: '已确认', answered: '已回复' }, text(report.status));
  return `报告 #${text(report.id)} ${status}`;
}

function overview(data: Fields, join: (...parts: string[]) => string): Summary {
  const workspace = fields(data.workspace);
  const tickets = list(data.tickets ?? data.duties);
  const ready = list(data.ready ?? fields(data.coordinator).ready);
  const groups = list(data.groups);
  const delivery = fields(data.delivery);
  const blocked = Array.isArray(data.blockers) ? data.blockers.length : tickets.filter(row => fields(row).wait).length;
  if (data.goal === '' && !data.workspace) return { tone: 'info', title: '尚未启动团队' };
  const paused = data.paused || data.controlMode === 'paused';
  const headline = data.closed ? label(states, text(delivery.state)) || '已关闭' : paused ? '已暂停'
    : data.continuation ? '精简概览' : `${groups.length} 组`;
  const meta = data.continuation ? ['详情需分页读取'] : [`${tickets.length} 张工单`, blocked ? `${blocked} 张等待` : '',
    Array.isArray(data.ready ?? fields(data.coordinator).ready) ? `${ready.length} 可派发` : ''];
  const unread = fields(data.collaboration).unread;
  if (unread) meta.push(`${text(unread)} 未读`);
  const report = fields(fields(data.supervision).current);
  if (report.id) meta.push(reportLabel(report));
  if (workspace.mode) meta.push(workspace.mode === 'isolated' ? '隔离' : '本地');
  const lines = preview(tickets, ticket => join(text(ticket.id), label(states, text(ticket.status)),
    text(ticket.reason || ticket.title), text(fields(ticket.active).member ?? ticket.member)));
  if (!lines.length && workspace.coordinatorMember) lines.push(text(workspace.coordinatorMember));
  return { tone: paused || blocked ? 'warning' : data.closed ? 'success' : 'info', title: headline, meta, lines };
}

function summarize(name: Tool, data: Fields, options: Options, error: boolean, message: string,
  join: (...parts: string[]) => string): Summary {
  if (options.cancelled) return { tone: 'pending', title: '已取消' };
  const failure = fields(data.failure);
  const state = text(data.reviewState ?? data.verdict ?? data.disposition ?? data.state);
  if (error || ['blocked', 'aborted', 'failed', 'conflict', 'recovery_required', 'reject', 'rejected', 'stale'].includes(state)) {
    const blocker = fields(list(data.blockers)[0]);
    const reason = text(failure.reason ?? data.reason ?? blocker.reason ?? data.message) || message;
    const next = text(failure.nextAction ?? data.nextAction ?? list(data.nextActions)[0] ?? blocker.nextAction);
    return { tone: 'error', title: error && state !== 'blocked' ? '执行失败' : label(states, state), meta: [text(failure.code ?? data.code)],
      lines: [reason, next && `下一步：${next}`].filter(Boolean) };
  }
  if (name === 'task') {
    const job = fields(data.async);
    const agents = list(data.results).length ? list(data.results) : list(data.progress);
    const failed = agents.some(item => fields(item).status === 'failed' || !!fields(item).exitCode);
    const running = options.isPartial || job.state === 'running';
    if (Array.isArray(data.ids) && !data.ids.length) return { tone: 'info', title: '暂无可派发工单' };
    const lines = preview(agents, row => join(text(row.id), row.exitCode === 0 ? '已结束' : row.exitCode ? `退出码 ${text(row.exitCode)}`
      : row.status === 'pending' ? '等待启动' : label(states, text(row.status)), text(row.stage ?? row.currentTool ?? row.lastIntent)));
    if (!lines.length) lines.push(text(job.jobId) || message);
    return { tone: failed ? 'error' : running ? 'running' : 'info', title: failed ? '调度异常' : running ? '后台运行' : '调度返回', lines };
  }
  if (options.isPartial) return { tone: 'running', title: '执行中', meta: [message] };
  if (name === 'board' || name === 'team_todo') return overview(data, join);
  if (name === 'supervise') {
    const report = fields(data.report);
    const feedback = fields(report.feedback);
    return { title: reportLabel(report), tone: report.status === 'adjust' ? 'warning' : report.status === 'confirmed' ? 'success' : 'info',
      meta: [text(report.coordinator), data.totalTickets !== undefined ? `已完成 ${text(data.done)}/${text(data.totalTickets)}` : '',
        data.changedSinceReport ? '报告后有变更' : ''],
      lines: [text(feedback.summary ?? report.summary), feedback.summary ? '' : text(report.next)].filter(Boolean) };
  }
  if (name === 'board_query') {
    if ('receipt' in data) {
      const receipt = fields(data.receipt);
      const result = fields(receipt.result);
      return { tone: data.receipt ? 'info' : 'warning', title: data.receipt ? '历史回执' : '未找到回执',
        meta: [text(receipt.kind), label(states, text(receipt.state)), label(states, text(result.disposition ?? result.state))] };
    }
    if ('value' in data || data.format === 'json') return { tone: 'info', title: data.next ? '详情分块' : '详情已读取',
      meta: [data.next ? `下一偏移 ${text(fields(data.next).detailOffset)}` : text(data.value), text(data.version).slice(0, 10)] };
    if ('tickets' in data || 'goal' in data) return overview(data, join);
    if (data.continuation) return { tone: 'info', title: '精简概览', meta: ['详情需分页读取'] };
    const items = list(data.items);
    return { tone: 'info', title: `${items.length} 条记录`, meta: [`${text(data.unread)} 未读`, `游标 ${text(data.nextCursor)}`],
      lines: preview(items, row => join(`#${text(row.seq)}`, text(row.groupId), text(row.kind), text(row.summary))) };
  }
  if (name === 'review_check') return { tone: data.exitCode === 0 ? 'success' : 'error',
    title: data.exitCode === 0 ? '检查通过' : '检查失败', meta: [text(data.observed), text(data.snapshotId)],
    lines: data.exitCode !== 0 && data.output ? [text(data.output)] : [] };
  const ticket = fields(data.ticket), group = fields(data.group), workspace = fields(data.workspace);
  const meta: string[] = [];
  if (name === 'ticket') meta.push(text(data.id ?? data.ticketId), label(states, text(ticket.status)), text(ticket.name));
  if (name === 'group') meta.push(text(group.groupId ?? data.groupId), label(states, text(group.state)), text(data.ticketId ?? fields(data.issue).issueId));
  if (name === 'project') meta.push(text(data.targetRef ?? workspace.targetRef).replace(/^refs\/heads\//, ''),
    text(data.commit ?? data.head ?? data.mainRev).slice(0, 10), text(fields(data.provider).state));
  if (name === 'handoff') meta.push(data.sealed && state !== 'sealed' ? '已封存' : '', Array.isArray(data.paths) ? `${data.paths.length} 个文件` : '');
  const revision = group.planRev ?? ticket.version ?? fields(data.goalPlan).revision ?? data.revision;
  if (revision !== undefined) meta.push(`r${text(revision)}`);
  const waiting = ['pending', 'verifying', 'freezing', 'checking'].includes(state);
  return { tone: waiting ? 'running' : state ? 'success' : 'info',
    title: label(states, state) || (data.initialization ? '需要初始化' : '已读取'), meta };
}

// Expanded views use only the public result, never the live store or a native task's private assignment.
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
      // Older replay entries may retain only the public text block.
      if (!Object.keys(data).length && content.startsWith('{')) {
        try { data = fields(JSON.parse(content)); } catch { /* An incomplete stream is still text. */ }
      }
      const structured = Object.keys(data).length > 0 && (name !== 'task' || Array.isArray(data.ids));
      const message = !structured || result.isError || options.isPartial ? clean(content.slice(0, 1024)) : '';
      const summary = summarize(name, data, options, !!result.isError, message, join);
      const tone = summary.tone === 'info' || summary.tone === 'running' ? 'accent' : summary.tone === 'pending' ? 'muted' : summary.tone;
      const status = theme.style(tone, `${theme.symbols.symbol(`status.${summary.tone}`)} ${summary.title}`);
      const meta = join(...(summary.meta ?? []));
      const notices = fields(data.conductorCollaboration);
      const inbox = list(notices.inbox).length;
      const lines = summary.lines ?? [];
      if (inbox) lines.push(`${inbox} 条协作通知`);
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
