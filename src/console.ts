import type { ExtensionAPI, ExtensionCommandContext } from '@oh-my-pi/pi-coding-agent';
import { isAbsolute } from 'node:path';
import { existsSync } from 'node:fs';
import type { Assignment, Board, Coordinator, GroupLease, Revision, Status, Store, Ticket, WorkGroup } from './model.ts';
import { exportNative, publicationNative } from './native-git.ts';
import { openTeamPanel } from './panel.ts';
import {
  assignmentPhaseLabel, clean, groupLabel, groupReviews, jobBelongsTo, leaseLabel, noGoal, outcomeLabel,
  reviewReady, reviews, statusLabel, ticketReviews, ticketStatus, ticketsByGroup, type ReviewRow,
} from './console-data.ts';

const views = {
  board: '查看工单状态、任务组、负责人和阻塞原因 [工单ID | 页码]',
  groups: '查看任务组、成员工单、组租约和分支 [组名] [页码]',
  workflow: '查看工作流与依赖图 [工单ID] [页码]',
  reviews: '查看待审项、审阅意见和证据 [工单ID | 组名] [页码]',
  decisions: '查看团队决策，最新优先 [页码]',
  progress: '查看目标、完成数和恢复指引',
};
type View = keyof typeof views | 'team';

const pageSize = 16;
const reasonLimit = 240;

function text(value: string, limit = 96): string {
  const sample = value.slice(0, limit * 4);
  const safe = clean(sample);
  if (sample.length === value.length && safe.length <= limit) return safe;
  return `${safe.slice(0, limit - 1).replace(/[\ud800-\udbff]$/, '').trimEnd()}…`;
}

function title(board: Board, label: string): string {
  const goal = board.native;
  const state = goal?.conflictingMain ? '发布冲突 · 已归档' : board.closed ? '已收口' : board.paused ? '已暂停' : '进行中';
  const version = goal ? `\n原生隔离：${text(goal.project)} · ${goal.published ? '已发布' : goal.publishing ? '待确认发布' : '集成'} ${text((goal.published ?? goal.head).slice(0, 12), 12)}` : '';
  return `${label} · ${state}\n目标：${text(board.goal, 160)}${version}`;
}

function pageRows<T>(rows: Iterable<T>, page: number, command: string, render: (row: T) => string, empty: string): string {
  const offset = (page - 1) * pageSize;
  const lines: string[] = [];
  let count = 0;
  for (const row of rows) {
    if (count >= offset && count < offset + pageSize) lines.push(render(row));
    count++;
  }
  const pages = Math.max(1, Math.ceil(count / pageSize));
  if (page > pages) return `页码超出范围（1–${pages}）。`;
  if (!count) return empty;
  if (pages > 1) {
    const navigation = [page > 1 ? `${command} ${page - 1}` : '', page < pages ? `${command} ${page + 1}` : ''].filter(Boolean);
    lines.push(`第 ${page}/${pages} 页，共 ${count} 条 · ${navigation.join(' ／ ')}`);
  }
  return lines.join('\n');
}

function listSummary<T>(items: readonly T[], render: (item: T) => string): string {
  const visible = items.slice(0, 4).map(render).join('、');
  return items.length > 4 ? `${visible} 等 ${items.length} 项` : visible;
}

function groupContext(ticket: Ticket): string {
  return ticket.group ? ` · 任务组 ${text(ticket.group, 63)}` : '';
}

function ticketHeading(ticket: Ticket): string {
  return `• ${text(ticket.id, 32)} · ${ticketStatus(ticket)} · ${text(ticket.title, 88)}`;
}

function revisionLine(revision: Pick<Revision, 'branch' | 'head'>): string {
  return `${text(revision.branch, 63)}@${text(revision.head, 66)}`;
}

function assignmentLine(active: Assignment): string {
  const phase = assignmentPhaseLabel[active.phase];
  const version = active.revision ? ` · ${text(active.revision.branch, 63)}@${text(active.revision.head.slice(0, 12), 12)}` : '';
  const lease = active.generation === undefined ? '' : ` · 第 ${active.generation} 代`;
  return `${text(active.member, 100)}（${text(active.role, 28)} · ${phase} · v${active.version}${lease}）${version}`;
}

function boardRow(ticket: Ticket): string {
  const owner = ticket.active ? assignmentLine(ticket.active)
    : `执行 ${text(ticket.role, 28)}${ticket.group ? '' : ` · 审阅 ${text(ticket.reviewer, 28)}`}`;
  const reason = ticket.reason ? `\n  原因：${text(ticket.reason, 132)}` : '';
  return `${ticketHeading(ticket)}${groupContext(ticket)}\n  ${owner}${reason}`;
}

function boardDetail(ticket: Ticket): string {
  const reviewer = `角色：执行 ${text(ticket.role, 32)} · ${ticket.group ? '按组审阅' : `审阅 ${text(ticket.reviewer, 32)}`} · ${ticket.access === 'inspect' ? '只读' : '可产出'}`;
  const lines = [boardRow(ticket), `  v${ticket.version} · 审阅未通过 ${ticket.failures} 次`, `  ${reviewer}`, `  说明：${text(ticket.brief, 180)}`];
  if (ticket.criteria.length) lines.push(`  验收：${listSummary(ticket.criteria, item => text(item, 64))}`);
  if (ticket.resources.length) lines.push(`  资源：${listSummary(ticket.resources, item => text(item, 64))}`);
  if (ticket.depends.length) lines.push(`  /workflow ${text(ticket.id, 32)} 查看依赖`);
  for (const h of ticket.history.slice(-4)) {
    if (h.revision) lines.push(`  ${text(h.member, 100)} · ${revisionLine(h.revision)}`);
  }
  if (ticket.group) lines.push(`  /groups ${text(ticket.group, 63)} 查看任务组 · /reviews ${text(ticket.group, 63)} 查看组审阅记录`);
  else if (ticket.history.some(entry => entry.phase === 'review')) lines.push(`  /reviews ${text(ticket.id, 32)} 查看审阅记录`);
  return lines.join('\n');
}

function* occupiedTickets(tickets: readonly Ticket[]) {
  for (const ticket of tickets) if (ticket.active) yield { ticket, active: ticket.active };
}

function groupSummary(group: WorkGroup, tickets: readonly Ticket[]): string {
  const status = reviewReady(group, tickets) ? `${groupLabel.open} · 待审` : groupLabel[group.status];
  const source = group.source ? revisionLine(group.source)
    : group.revision ? `集成提交 ${text(group.revision.base, 66)}` : '首次派发时的最新集成版本';
  const lines = [
    `• ${text(group.name, 63)} · ${status} · ${tickets.length} 张工单`,
    `  分支：${group.revision ? revisionLine(group.revision) : '尚未创建'}`,
    `  来源：${source}`,
  ];
  if (group.frozen) lines.push(`  冻结：${revisionLine(group.frozen)}`);
  if (group.candidate) lines.push(`  集成候选：${revisionLine(group.candidate)}`);
  if (group.lease) lines.push(`  组租约：${text(group.lease.member, 100)} · ${leaseLabel(group.lease)}`);
  let cleanup = 0;
  for (const lease of group.previousLeases ?? []) if (lease.cwd && existsSync(lease.cwd)) cleanup++;
  if (cleanup) lines.push(`  历史租约：${cleanup} 个工作区待回收`);
  if (group.reason) lines.push(`  原因：${text(group.reason, reasonLimit)}`);
  return lines.join('\n');
}

function groupRow(group: WorkGroup, tickets: readonly Ticket[]): string {
  const summary = groupSummary(group, tickets);
  if (!tickets.length) return summary;
  return `${summary}\n  工单：${listSummary(tickets, ticket => `${text(ticket.id, 32)}（${ticketStatus(ticket)}）`)}`;
}

function* newestDecisions(decisions: readonly string[]) {
  for (let i = decisions.length - 1; i >= 0; i--) yield { number: i + 1, note: decisions[i] };
}

function reviewRow(row: ReviewRow): string {
  if ('status' in row) {
    const owner = row.active ? ` · ${assignmentLine(row.active)}` : '';
    const frozen = row.frozen ? `\n  冻结：${revisionLine(row.frozen)}` : '';
    return `• 任务组 ${text(row.group, 63)} · ${statusLabel[row.status]}${owner}${frozen}`;
  }
  if ('ticket' in row) {
    const { ticket } = row;
    const reviewer = ticket.active ? assignmentLine(ticket.active) : `审阅角色 ${text(ticket.reviewer, 32)}`;
    return `• ${text(ticket.id, 32)} · ${statusLabel[ticket.status]} · ${reviewer}`;
  }
  const { entry, group } = row;
  const id = group ? `任务组 ${text(group, 63)} · 工单 ${text(entry.id, 32)}` : text(entry.id, 32);
  const reporter = entry.revision || entry.generation !== undefined ? assignmentLine(entry) : `${text(entry.member, 48)}（${text(entry.role, 28)}）`;
  const report = entry.report;
  const heading = `• ${id} · v${entry.version} · ${reporter} · ${report ? outcomeLabel[report.outcome] : '已中断'}`;
  if (!report) return entry.reason ? `${heading}\n  原因：${text(entry.reason, 148)}` : heading;
  return `${heading}\n  ${text(report.summary, 160)}${report.evidence.length ? `\n  证据：${listSummary(report.evidence, item => text(item, 72))}` : ''}`;
}

function progress(board: Board): string {
  const counts: Record<Status, number> = {
    pending: 0, ready: 0, running: 0, blocked: 0, submitted: 0, reviewing: 0, approved: 0, verifying: 0, rework: 0, escalated: 0, done: 0, cancelled: 0,
  };
  for (const ticket of board.tickets) counts[ticket.status]++;
  const inScope = board.tickets.length - counts.cancelled;
  const lines = [title(board, '团队进度')];
  const goal = board.native;
  const groups = goal?.groups;
  if (!board.tickets.length) lines.push('尚无工单。');
  else {
    const completed = inScope ? `已完成 ${counts.done}/${inScope}（不含已取消）` : '没有范围内工单';
    lines.push(`${completed} · 已取消 ${counts.cancelled}`);
    const remaining = (Object.keys(counts) as Status[]).filter(status => status !== 'done' && status !== 'cancelled' && counts[status]);
    if (remaining.length) lines.push((groups ? '工单：' : '') + remaining.map(status =>
      `${groups && status === 'submitted' ? '已提交' : statusLabel[status]} ${counts[status]}`).join(' · '));
  }
  let unfinishedGroups = 0;
  if (groups) {
    if (!groups.length) lines.push('尚无任务组。');
    else {
      const groupCounts: Record<WorkGroup['status'], number> = {
        open: 0, reviewing: 0, approved: 0, verifying: 0, blocked: 0, done: 0, discarded: 0,
      };
      for (const group of groups) groupCounts[group.status]++;
      const inScopeGroups = groups.length - groupCounts.discarded;
      unfinishedGroups = inScopeGroups - groupCounts.done;
      const completed = inScopeGroups ? `已完成任务组 ${groupCounts.done}/${inScopeGroups}（不含已淘汰）` : '没有范围内任务组';
      lines.push(`${completed} · 已淘汰 ${groupCounts.discarded}`);
      const remaining = (Object.keys(groupCounts) as WorkGroup['status'][]).filter(status =>
        status !== 'done' && status !== 'discarded' && groupCounts[status]);
      if (remaining.length) lines.push(`任务组：${remaining.map(status => `${groupLabel[status]} ${groupCounts[status]}`).join(' · ')}`);
    }
  }
  if (goal?.published) lines.push('使用 /export-team 绝对路径 将发布版本导出到空目录。');
  if (goal?.conflictingMain) lines.push(`未确认发布，保留分支 ${revisionLine(goal)}。`);
  if (goal?.publishing) {
    lines.push('请主代理重试 project finish 确认发布；若 main 已由其他提交推进，可用 /archive-conflict 原因 保留分支并归档。');
    return lines.join('\n');
  }
  if (board.closed) return lines.join('\n');
  if (board.paused) lines.push('允许再次派发：/resume-team。');
  if (counts.pending || counts.blocked) lines.push('用 /workflow 查前置工单；用 /board 查阻塞原因，排除后请主代理解阻。');
  if (counts.rework || counts.escalated) lines.push('用 /reviews 查返工发现；已升级工单请主代理处理后再派发。');
  if (counts.running || counts.reviewing || counts.verifying) {
    lines.push('用 /team 看占用、/jobs 查运行情况。成员确已停止且占用仍未释放时，才使用 /reconcile MEMBER REASON。');
    if (board.native) lines.push('确认整个任务组及其相关写入均已停止后，可用 /reconcile GROUP REASON 解除该组占用。');
  }
  if (unfinishedGroups) lines.push('用 /groups 查任务组与冻结提交；用 /reviews 查整组审阅和集成验证。');
  if (inScope > 0 && counts.done === inScope && !unfinishedGroups) lines.push('范围内工单均已完成；请主代理核对交付后收口。');
  return lines.join('\n');
}

export function formatConsole(board: Board, view: View, args = ''): string {
  if (!board.goal.trim()) return noGoal;
  if (view === 'progress') return args.trim() ? '用法：/progress' : progress(board);

  const selector = view === 'board' ? '[工单ID | 页码]' : view === 'workflow' ? '[工单ID] [页码]'
    : view === 'reviews' ? '[工单ID | 组名] [页码]' : view === 'groups' ? '[组名] [页码]' : undefined;
  const [first, second, extra] = args.trim().split(/\s+/, 3);
  const target = selector && first && !/^\d+$/.test(first) ? first : undefined;
  const pageArg = target ? second : first;
  const page = pageArg ? Number(pageArg) : 1;
  if (extra || (!target && second) || (view === 'board' && target && second) ||
      (pageArg && (!/^[1-9]\d*$/.test(pageArg) || !Number.isSafeInteger(page)))) {
    return `用法：/${view} ${selector ?? '[页码]'}`;
  }
  const goal = board.native;
  const groups = goal?.groups;
  const group = target && (view === 'groups' || view === 'reviews') ? groups?.find(item => item.name === target) : undefined;
  const ticket = target && !group && view !== 'groups' ? board.tickets.find(item => item.id === target) : undefined;

  if (view === 'groups') {
    if (!goal) return '任务组仅原生隔离模式可用。';
    if (target && !group) return `未找到任务组 ${text(target, 63)}。用 /groups 查看组名。`;
    if (group) {
      const tickets = board.tickets.filter(item => item.group === group.name);
      const rows = pageRows(tickets, page, `/groups ${text(group.name, 63)}`, ticketHeading, '尚无成员工单。');
      const recovery = group.lease && group.lease.state !== 'closed'
        ? `\n确认该组及所有成员停止后，用 /reconcile ${text(group.name, 63)} 原因 解除占用。` : '';
      return `${title(board, '任务组')}\n${groupSummary(group, tickets)}\n${rows}${recovery}`;
    }
    const list = groups ?? [];
    const grouped = ticketsByGroup(list, board.tickets);
    const rows = pageRows(list, page, '/groups', item => groupRow(item, grouped.get(item.name)!), '尚无任务组。');
    return `${title(board, '任务组')}\n${rows}${list.length ? '\n用 /groups 组名 查看完整成员工单。' : ''}`;
  }
  if (target && !ticket && !group) {
    const kind = view === 'reviews' && groups?.length ? '工单或任务组' : '工单';
    const help = kind === '工单' ? '用 /board 查看工单 ID。' : '用 /board 查看工单 ID，或用 /groups 查看组名。';
    return `未找到${kind} ${text(target, kind === '工单' ? 32 : 63)}。${help}`;
  }

  if (view === 'team') {
    const rows = pageRows(occupiedTickets(board.tickets), page, '/team', ({ ticket, active }) =>
      `• ${text(active.id, 32)}${groupContext(ticket)} · ${assignmentLine(active)}`, '当前没有成员占用工单。');
    return `${title(board, '团队成员（按工单占用）')}\n${rows}\n成员名对应工单占用，不代表进程正在运行。用 /jobs 查看本会话的运行情况。`;
  }
  if (view === 'decisions') {
    return `${title(board, '决策记录')}\n${pageRows(newestDecisions(board.decisions), page, '/decisions', row => `• ${row.number} · ${text(row.note, 220)}`, '尚无决策记录。')}`;
  }
  if (view === 'board') {
    const rows = ticket ? boardDetail(ticket) : pageRows(board.tickets, page, '/board', boardRow, '尚无工单。');
    return `${title(board, '工单看板')}\n${rows}`;
  }
  if (view === 'reviews') {
    const reviewedGroup = group ?? (ticket?.group ? groups?.find(item => item.name === ticket.group) : undefined);
    const command = target ? `/reviews ${text(target, group ? 63 : 32)}` : '/reviews';
    const rows = reviewedGroup ? groupReviews(reviewedGroup, board.tickets.filter(item => item.group === reviewedGroup.name))
      : ticket ? ticketReviews(ticket) : reviews(board);
    return `${title(board, '审阅记录')}\n${pageRows(rows, page, command, reviewRow, '没有待审或已记录的审阅。')}`;
  }

  const byId = new Map<string, Ticket>();
  for (const item of board.tickets) byId.set(item.id, item);
  const prereq = (id: string) => {
    const dependency = byId.get(id);
    return `${text(id, 32)}（${dependency ? ticketStatus(dependency) : '缺少记录'}）`;
  };
  const flow = goal ? '同一组租约的执行成员共享原生工作区，各自执行并提交工单证据。所有未取消工单提交后，整组冻结 → 一次审阅 → 如需集成则验证一次 → 完成；项目收口时发布。\n同组依赖等前置工单提交，跨组依赖等前置组完成。用 /groups 查看任务组。'
    : '可派发 → 执行 → 提审 → 审阅 → 完成；退回后返工，阻塞或升级时由主代理处理。';
  if (ticket) {
    const id = text(ticket.id, 32);
    const rows = pageRows(ticket.depends, page, `/workflow ${id}`, dependencyId => {
      const reason = byId.get(dependencyId)?.reason;
      return `• ${prereq(dependencyId)}${reason ? ` · ${text(reason, 132)}` : ''}`;
    }, '没有前置工单。');
    return `${title(board, '依赖图')}\n${ticketHeading(ticket)}${groupContext(ticket)} 的前置工单\n${rows}`;
  }
  const rows = pageRows(board.tickets, page, '/workflow', item => {
    const id = text(item.id, 32);
    return `• ${id}（${ticketStatus(item)}）${groupContext(item)} ← ${listSummary(item.depends, prereq) || '无前置工单'}`;
  }, '尚无工单。');
  return `${title(board, '工作流与依赖图')}\n${flow}\n← 表示依赖右侧工单；用 /workflow 工单ID 查看完整依赖。\n${rows}`;
}

function findAssignment(board: Board, member: string): Assignment | undefined {
  for (const ticket of board.tickets) if (ticket.active?.member === member) return ticket.active;
}

function confirmable(ctx: ExtensionCommandContext, member: string, pid?: number): boolean {
  const jobs = ctx.getAsyncJobSnapshot();
  if (!jobs) {
    ctx.ui.notify('无法检查本会话的运行情况，未释放任何占用。', 'warning');
    return false;
  }
  const active = jobs.running.find(job => jobBelongsTo(job, member));
  if (active) {
    ctx.ui.notify(`成员仍有活跃作业 ${text(active.id, 64)}。请用 /jobs 检查，停止并确认其退出后再试。`, 'warning');
    return false;
  }
  if (!ctx.isIdle()) {
    ctx.ui.notify('主会话仍在处理工作；请等待本轮结束后再释放占用。', 'warning');
    return false;
  }
  if (pid !== undefined) {
    try {
      process.kill(pid, 0);
      ctx.ui.notify(`组租约记录的进程 ${pid} 仍在运行，未释放占用。`, 'warning');
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
        ctx.ui.notify(`无法核实组租约记录的进程 ${pid} 已退出，未释放占用。`, 'warning');
        return false;
      }
    }
  }
  return true;
}

function noActiveChildren(board: Board, ctx: ExtensionCommandContext): boolean {
  const child = board.tickets.find(ticket => ticket.active)?.active;
  if (!child) return true;
  ctx.ui.notify(`协调者仍有工单占用：${text(child.member, 100)}。请先核实在途成员，确认停止后逐一使用 /reconcile，再处理协调者。`, 'warning');
  return false;
}

async function reconcileCoordinator(
  board: Board, coordinator: Coordinator, reason: string, ctx: ExtensionCommandContext, store: (cwd: string) => Store,
): Promise<void> {
  const { member, session: owner } = coordinator;
  const cwd = ctx.cwd;
  const session = ctx.sessionManager.getSessionId();
  if (!noActiveChildren(board, ctx) || !confirmable(ctx, member)) return;
  const confirmed = await ctx.ui.confirm('确认协调者已经停止？', [
    `协调者：${member}`,
    `原因：${reason}`,
    owner === session ? '作业列表只能检查本会话。' : '占用来自另一会话，本会话无法检查其运行情况。',
    '仅在你已独立确认协调者及其子成员、相关写入作业都已停止时继续。此操作只解除协调者登记，不会终止进程。',
  ].join('\n'));
  if (confirmed !== true) return;
  if (ctx.cwd !== cwd || ctx.sessionManager.getSessionId() !== session) {
    ctx.ui.notify('会话或目录已变更，未解除协调者登记。', 'warning');
    return;
  }
  const ledger = store(cwd);
  const latest = ledger.view();
  const current = latest.coordinator;
  if (!current || current.member !== member || current.session !== owner || current.parent !== coordinator.parent ||
      current.childSession !== coordinator.childSession || current.state !== coordinator.state) {
    ctx.ui.notify('协调者登记已变更，未解除登记。请用 /team 查看当前状态。', 'warning');
    return;
  }
  if (!noActiveChildren(latest, ctx) || !confirmable(ctx, member)) return;
  ledger.stopCoordinator(member, reason);
  ctx.ui.notify(`已确认 ${member} 停止，当前目标可重新登记协调者。`, 'info');
}

function sameAssignment(current: Assignment | undefined, prior: Assignment): boolean {
  return current?.member === prior.member && current.id === prior.id && current.phase === prior.phase &&
    current.version === prior.version && current.session === prior.session && current.group === prior.group &&
    current.generation === prior.generation && current.sid === prior.sid && current.cwd === prior.cwd;
}

function leaseAssignments(board: Board, lease: GroupLease): Assignment[] {
  const result: Assignment[] = [];
  for (const { active } of board.tickets) {
    if (active?.generation === lease.generation && active.member.startsWith(`${lease.member}.`)) result.push(active);
  }
  return result;
}

function sameLease(current: GroupLease | undefined, prior: GroupLease): boolean {
  return current?.member === prior.member && current.owner === prior.owner && current.generation === prior.generation &&
    current.phase === prior.phase && current.state === prior.state && current.sid === prior.sid &&
    current.cwd === prior.cwd && current.pid === prior.pid;
}

async function reconcileGroup(
  board: Board, name: string, lease: GroupLease, reason: string, ctx: ExtensionCommandContext, store: (cwd: string) => Store,
): Promise<void> {
  const assignments = leaseAssignments(board, lease);
  if (!assignments.length) {
    ctx.ui.notify(`任务组 ${name} 没有工单占用。`, 'warning');
    return;
  }
  const cwd = ctx.cwd;
  const session = ctx.sessionManager.getSessionId();
  if (!confirmable(ctx, lease.member, lease.pid)) return;
  const confirmed = await ctx.ui.confirm('确认整个任务组已经停止？', [
    `任务组：${name} · ${lease.member} · ${leaseLabel(lease)}`,
    ...assignments.map(entry => `工单 ${text(entry.id, 32)} · ${assignmentLine(entry)}`),
    `原因：${reason}`,
    '作业列表只能检查本会话。仅在你已独立确认组代理、上述所有成员及其相关写入作业全部停止时继续。',
    '此操作只释放该组工单的占用并关闭租约，不会终止进程。',
  ].join('\n'));
  if (confirmed !== true) return;
  if (ctx.cwd !== cwd || ctx.sessionManager.getSessionId() !== session) {
    ctx.ui.notify('会话或目录已变更，未释放任何占用。', 'warning');
    return;
  }
  const ledger = store(cwd);
  const latest = ledger.view();
  const current = latest.native?.groups?.find(group => group.name === name)?.lease;
  const stillAssigned = leaseAssignments(latest, lease);
  if (!sameLease(current, lease) || stillAssigned.length !== assignments.length ||
      assignments.some((entry, index) => !sameAssignment(stillAssigned[index], entry))) {
    ctx.ui.notify('组租约或工单占用已变更，未释放任何占用。请用 /team 查看当前状态。', 'warning');
    return;
  }
  if (!confirmable(ctx, lease.member, lease.pid)) return;
  for (const entry of assignments) ledger.interrupt(entry.member, reason);
  ctx.ui.notify(`已解除 ${name} 第 ${lease.generation} 代的 ${assignments.length} 个工单占用。请核对已保存版本，再请主代理解阻并按新代次恢复。`, 'info');
}

async function reconcile(args: string, ctx: ExtensionCommandContext, store: (cwd: string) => Store): Promise<void> {
  const match = /^([A-Za-z][A-Za-z0-9-]{0,47}(?:\.[A-Za-z][A-Za-z0-9-]{0,47}){0,2})\s+([\s\S]+)$/.exec(args.trim());
  const reason = match && clean(match[2].slice(0, reasonLimit + 1));
  if (!match || !reason || match[2].length > reasonLimit) {
    ctx.ui.notify(`用法：/reconcile MEMBER 或 GROUP，再附原因（必填，最多 ${reasonLimit} 字符）。`, 'warning');
    return;
  }
  const member = match[1];
  const cwd = ctx.cwd;
  const session = ctx.sessionManager.getSessionId();
  const board = store(cwd).view();
  if (!board.goal) {
    ctx.ui.notify(noGoal, 'warning');
    return;
  }
  const coordinator = board.coordinator;
  if (coordinator?.member === member && coordinator.state !== 'stopped') {
    return reconcileCoordinator(board, coordinator, reason, ctx, store);
  }
  const assignment = findAssignment(board, member);
  if (!assignment) {
    const group = board.native?.groups?.find(group => group.name === member || group.lease?.member === member);
    if (group?.lease && group.lease.state !== 'closed') return reconcileGroup(board, group.name, group.lease, reason, ctx, store);
    ctx.ui.notify(`没有找到 ${member} 的占用。用 /team 查看成员名或任务组。`, 'warning');
    return;
  }
  if (!confirmable(ctx, member)) return;
  const id = text(assignment.id, 32);
  const confirmed = await ctx.ui.confirm('确认成员已经停止？', [
    `成员：${member}`,
    `工单 ${id} · ${assignmentLine(assignment)}`,
    `原因：${reason}`,
    assignment.session === session ? '作业列表只能检查本会话。' : '占用来自另一会话，本会话无法检查其运行情况。',
    '仅在你已独立确认该成员及其相关写入作业全部停止时继续。此操作只释放工单占用，不会终止进程。',
  ].join('\n'));
  if (confirmed !== true) return;
  if (ctx.cwd !== cwd || ctx.sessionManager.getSessionId() !== session) {
    ctx.ui.notify('会话或目录已变更，未释放任何占用。', 'warning');
    return;
  }
  const ledger = store(cwd);
  const current = findAssignment(ledger.view(), member);
  if (!sameAssignment(current, assignment)) {
    ctx.ui.notify('占用已变更，未释放任何占用。请用 /team 查看当前状态。', 'warning');
    return;
  }
  if (!confirmable(ctx, member)) return;
  ledger.interrupt(member, reason);
  ctx.ui.notify(`已释放 ${member} 的占用；${id} 已阻塞。请核对${assignment.generation === undefined ? '在途产物' : '已保存版本'}，再请主代理解阻。`, 'info');
}

export function registerConsole(pi: ExtensionAPI, store: (cwd: string) => Store): void {
  function command(name: string, description: string, handler: (args: string, ctx: ExtensionCommandContext) => void | Promise<void>) {
    pi.registerCommand(name, {
      description,
      async handler(args, ctx) {
        if (ctx.agent.kind !== 'main' || ctx.mode !== 'tui' || !ctx.hasUI) return;
        try {
          await handler(args, ctx);
        } catch (error) {
          ctx.ui.notify(`/${name} 失败：${text(error instanceof Error ? error.message : String(error), 180)}`, 'error');
        }
      },
    });
  }

  command('team', '打开团队只读面板', (args, ctx) => {
    if (args.trim()) return ctx.ui.notify('用法：/team', 'warning');
    return openTeamPanel(ctx, store(ctx.cwd));
  });

  for (const view of Object.keys(views) as (keyof typeof views)[]) command(view, views[view], (args, ctx) => {
    const content = formatConsole(store(ctx.cwd).view(), view, args);
    // Preserve line breaks and prevent stored text from injecting Markdown markup.
    const markdown = content.replace(/[\\`*_{}\[\]()#+.!>|~&<-]/g, '\\$&').replace(/\n/g, '  \n');
    pi.sendMessage({ customType: 'omp-conductor-console', content: markdown, display: true, excludeFromContext: true });
  });

  for (const paused of [true, false]) {
    const name = paused ? 'pause-team' : 'resume-team';
    command(name, paused ? '暂停新派发，不停止在途成员' : '恢复允许派发', (args, ctx) => {
      if (args.trim()) return ctx.ui.notify(`用法：/${name}`, 'warning');
      const ledger = store(ctx.cwd);
      const board = ledger.view();
      if (!board.goal) return ctx.ui.notify(noGoal, 'warning');
      if (board.closed) return ctx.ui.notify('团队目标已收口，无需调整派发状态。', 'warning');
      if (board.paused !== paused) ledger.pause(paused);
      ctx.ui.notify(paused ? '派发已暂停；在途成员不会停止，仍可提交。' : '已恢复派发权限；协调者可继续安排工作。', 'info');
    });
  }
  command('archive-conflict', '仅用户：发生 main 发布冲突后保留分支并归档 REASON', async (args, ctx) => {
    const reason = clean(args.trim());
    if (!reason || reason.length > reasonLimit) throw new Error(`请提供归档原因，最多 ${reasonLimit} 字符。`);
    const cwd = ctx.cwd;
    const session = ctx.sessionManager.getSessionId();
    const board = store(cwd).view();
    const goal = board.native;
    if (!ctx.isIdle() || !goal?.publishing) throw new Error('仅在主会话空闲且原生项目待确认发布时可用。');
    const confirmed = await ctx.ui.confirm('确认在发布冲突时归档？',
      `${text(goal.project)} · ${revisionLine(goal)}\n保留已验证分支，不改写 main，不标记发布成功。\n原因：${reason}`);
    if (confirmed !== true) return;
    const { current, status } = await publicationNative(goal);
    if (status !== 'conflict') throw new Error('未发现其他发布，请让主代理继续 project finish。');
    if (!ctx.isIdle() || cwd !== ctx.cwd || ctx.sessionManager.getSessionId() !== session) throw new Error('会话状态已变化，未归档。');
    store(cwd).archiveConflict(board.tickets[0].id, current, reason);
    ctx.ui.notify('已按发布冲突归档，保留原分支。可以开始新目标。', 'info');
  });
  command('export-team', '导出已发布版本到空目录 ABSOLUTE_PATH', async (args, ctx) => {
    const goal = store(ctx.cwd).view().native;
    const path = args.trim();
    if (!goal?.published || !isAbsolute(path)) throw new Error('请在原生项目发布后指定空目录的绝对路径。');
    await exportNative(goal, path);
    ctx.ui.notify(`已导出版本 ${text(goal.published, 66)} 到 ${text(path, 160)}`, 'info');
  });
  command('reconcile', '仅用户：确认停止后释放工单占用、组租约或协调者登记 MEMBER|GROUP REASON', (args, ctx) => reconcile(args, ctx, store));
}
