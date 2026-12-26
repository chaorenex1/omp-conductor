import {
  assignmentPhaseLabel, clean, groupLabel, leaseLabel, noGoal, outcomeLabel, reviewReady, reviews, statusLabel, ticketStatus, ticketsByGroup,
} from './console-data.ts';
import type { Assignment, Board, GroupLease, RecordEntry, Revision, TeamPlan, Ticket, WorkGroup } from './model.ts';

export const panelTabs = ['团队概览', '任务组', 'TODO 看板', '工单视图', '分支与版本', '验收记录', '团队消息', '决策记录', '运行汇报'] as const;
export type Tone = 'accent' | 'muted' | 'warning' | 'success' | 'error';
export interface PanelLink { tab: number; key: string; label: string }
export interface PanelRow {
  key: string;
  title: string;
  subtitle?: string;
  tone?: Tone;
  detail: () => string[];
  links?: () => PanelLink[];
}
export interface PanelPage { rows: PanelRow[]; empty: string }

type Version = Pick<Revision, 'branch' | 'head'>;
const clock = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium', hourCycle: 'h23' });
const coordinatorLabel = { starting: '启动中', running: '已登记运行', stopped: '已停止' };
const todoLabel = { pending: '待办', in_progress: '进行中', completed: '已完成', blocked: '阻塞', abandoned: '已放弃' };

function when(at: number): string {
  return Math.abs(at) <= 8.64e15 ? clock.format(at) : '时间未知';
}

function row(key: string, title: string, subtitle: string | undefined, detail: () => string[], tone?: Tone): PanelRow {
  return { key, title: clean(title), subtitle: subtitle === undefined ? undefined : clean(subtitle), tone, detail };
}

export function boardStatus(board: Board): { text: string; tone: Tone } {
  if (!board.goal.trim()) return { text: '未设置目标', tone: 'muted' };
  const goal = board.native;
  if (goal?.conflictingMain) return { text: '发布冲突 · 已归档', tone: 'warning' };
  if (goal?.published) return { text: '已发布', tone: 'success' };
  if (goal?.publishing) return { text: '待确认发布', tone: 'warning' };
  if (board.closed) return { text: '已收口', tone: 'success' };
  if (board.paused) return { text: '已暂停派发', tone: 'warning' };
  if (board.coordinator?.state === 'stopped') return { text: '协调者已停止', tone: 'warning' };
  if (board.coordinator?.state === 'starting') return { text: '协调者启动中', tone: 'accent' };
  return { text: board.coordinator ? '进行中' : '等待协调者', tone: board.coordinator ? 'accent' : 'muted' };
}

function version(value?: Version): string { return value ? `${value.branch}@${value.head}` : '尚未创建'; }
function assignment(entry: Assignment): string {
  return `${entry.member}（${entry.role} / ${assignmentPhaseLabel[entry.phase]} / v${entry.version}${entry.generation === undefined ? '' : ` / 第 ${entry.generation} 代`}）`;
}

function isolationDetail(receipt: GroupLease['isolation']): string {
  if (!receipt) return '实际后端：未知（无工作区回执）';
  const fallback = receipt.fellBack ? `回退原因：${receipt.fallbackReason || 'OMP 未提供'}` : '未回退';
  return `实际后端：${receipt.actualBackend}（请求 ${receipt.requestedBackend}） / ${fallback}`;
}

function leaseDetail(lease: GroupLease): string {
  return `${lease.member} / ${leaseLabel(lease)}${lease.pid === undefined ? '' : ` / PID ${lease.pid}`}${lease.cwd ? `\n  工作区：${lease.cwd}\n  ${isolationDetail(lease.isolation)}` : ''}`;
}

function assignmentDetail(entry: Assignment): string[] {
  const lines = [assignment(entry)];
  if (entry.revision) lines.push(`版本：${version(entry.revision)}`);
  if (entry.cwd && entry.generation !== undefined) {
    lines.push(entry.phase === 'work' ? '工作区：继承本代组租约' : isolationDetail(entry.isolation));
  }
  if (entry.start) lines.push(`开始版本：${entry.start}`);
  for (const commit of entry.commits ?? []) lines.push(`提交：${commit}`);
  return lines;
}
function evidence(entry: RecordEntry): string[] {
  const lines = assignmentDetail(entry);
  const report = entry.report;
  if (report) {
    lines.push(`结论：${outcomeLabel[report.outcome]}\n${report.summary}`);
    for (const item of report.evidence) lines.push(`证据：${item}`);
  } else lines.push('结论：已中断');
  if (entry.reason) lines.push(`原因：${entry.reason}`);
  return lines;
}

export function createPanelData(board: Board): (index: number) => PanelPage {
  const goal = board.native;
  const backend = goal ? '原生隔离' : '本地模式';
  const groups = goal?.groups ?? [];
  const pages = new Map<number, PanelPage>();
  let indexes: { byGroup: Map<string, Ticket[]>; byId: Map<string, Ticket> } | undefined;
  const lookups = () => indexes ??= {
    byGroup: ticketsByGroup(groups, board.tickets), byId: new Map(board.tickets.map(ticket => [ticket.id, ticket])),
  };
  const dependency = (id: string): string => {
    const target = lookups().byId.get(id);
    if (!target) return `${id}（缺少记录）`;
    return `${id}（${ticketStatus(target)}${target.group ? ` / ${target.group}` : ''}）${target.reason ? ` · ${target.reason}` : ''}`;
  };
  const members = (group: WorkGroup) => lookups().byGroup.get(group.name)!;
  const groupStatus = (group: WorkGroup) => reviewReady(group, members(group)) ? '等待整组审阅' : groupLabel[group.status];

  function ticketRow(ticket: Ticket): PanelRow {
    const person = ticket.active?.member ?? ticket.history.at(-1)?.member;
    return row(ticket.id, `${ticket.id}  ${ticket.title}`, [ticketStatus(ticket), ticket.group, person].filter(Boolean).join(' / '), () => [
      `状态：${ticketStatus(ticket)} / v${ticket.version}${ticket.failures ? ` / 审阅未通过 ${ticket.failures} 次` : ''}`,
      ...(ticket.group ? [`任务组：${ticket.group}`] : []),
      `执行角色：${ticket.role} / ${ticket.access === 'inspect' ? '只读' : '可产出'}`,
      ...(ticket.group ? [] : [`审阅角色：${ticket.reviewer}`]),
      ...(ticket.active ? ['当前负责人（工单占用）：', ...assignmentDetail(ticket.active)] : person ? [`最近负责人：${person}`] : ['当前没有负责人']),
      ...(ticket.reason ? [`原因：${ticket.reason}`] : []),
      `说明：${ticket.brief}`,
      ...ticket.depends.map(id => `依赖 ← ${dependency(id)}`),
      ...ticket.criteria.map(criterion => `验收条件：${criterion}`),
      ...ticket.resources.map(resource => `资源：${resource}`),
      ...(ticket.history.length ? ['', '交付与派工记录（最新在前）'] : []),
      ...ticket.history.toReversed().flatMap(entry => [...evidence(entry), '']),
    ], ['blocked', 'rework', 'escalated'].includes(ticket.status) ? 'warning' : undefined);
  }

  function groupRow(group: WorkGroup): PanelRow {
    const tickets = members(group);
    let received = 0;
    let eligible = 0;
    for (const ticket of tickets) {
      if (ticket.status === 'cancelled') continue;
      eligible++;
      if (ticket.status === 'done' || ticket.history.some(entry => entry.phase === 'work' && entry.version === ticket.version && entry.report?.outcome === 'submit')) received++;
    }
    return row(group.name, group.name, `${groupStatus(group)} / ${eligible ? `本版交件 ${received}/${eligible}` : '无有效工单'}`, () => [
      `状态：${groupStatus(group)}`,
      `协作分支：${version(group.revision)}`,
      ...(group.frozen ? [`冻结：${version(group.frozen)}`] : []),
      ...(group.candidate ? [`集成候选：${version(group.candidate)}`] : []),
      ...(group.reason ? [`原因：${group.reason}`] : []),
      ...(group.lease ? [`当前组租约：${leaseDetail(group.lease)}`,
        ...(group.lease.state === 'closed' ? [] : [`登记不代表仍在运行。确认全组停止后，可用 /reconcile ${group.name} 原因。`])] : []),
      ...(group.previousLeases?.toReversed().map(lease => `历史组租约：${leaseDetail(lease)}`) ?? []),
      '',
      tickets.length ? '组内工单与分工' : '尚无成员工单。',
      ...tickets.flatMap(ticket => [
        `${ticket.id}  ${ticket.title}（${ticketStatus(ticket)}）`,
        `  ${ticket.active ? assignment(ticket.active) : ticket.history.at(-1)?.member ?? `执行角色 ${ticket.role}`}`,
        ...ticket.depends.map(id => `  依赖 ← ${dependency(id)}`),
        ...(ticket.reason ? [`  原因：${ticket.reason}`] : []),
      ]),
    ], group.status === 'blocked' ? 'warning' : undefined);
  }

  function todoRow(plan: TeamPlan): PanelRow {
    let completed = 0, active = 0, blocked = 0, total = 0;
    for (const phase of plan.list) for (const item of phase.items) {
      if (item.status === 'completed') completed++;
      if (item.status === 'in_progress') active++;
      if (item.status === 'blocked') blocked++;
      total++;
    }
    const counts = total ? `完成 ${completed}/${total} / 进行中 ${active} / 阻塞 ${blocked}` : '清单为空';
    return row(plan.member, plan.member, `${assignmentPhaseLabel[plan.phase]} / ${counts}`, () => [
      `职责：${assignmentPhaseLabel[plan.phase]}`,
      ...(plan.group ? [`任务组：${plan.group}`] : []),
      ...(plan.ticket ? [`工单：${plan.ticket}`] : []),
      `更新：${when(plan.updatedAt)}`, counts,
      '清单完成不代表工单已交付或通过验收。',
      ...plan.list.flatMap(phase => ['', phase.phase, ...phase.items.map(item =>
        `  ${todoLabel[item.status]}  ${item.task}${item.reason ? `\n  原因：${item.reason}` : ''}`)]),
    ], blocked ? 'warning' : undefined);
  }

  function overview(): PanelPage {
    const counts = new Map<string, number>();
    for (const ticket of board.tickets) counts.set(ticketStatus(ticket), (counts.get(ticketStatus(ticket)) ?? 0) + 1);
    const cancelled = counts.get(statusLabel.cancelled) ?? 0;
    const scope = board.tickets.length - cancelled;
    const groupScope = groups.filter(group => group.status !== 'discarded').length;
    const blockedTickets = board.tickets.filter(ticket => ['blocked', 'rework', 'escalated'].includes(ticket.status));
    const blockedGroups = groups.filter(group => group.status === 'blocked');
    const blockedPlans = (board.todos ?? []).filter(plan => plan.list.some(phase => phase.items.some(item => item.status === 'blocked')));
    const coordination = board.coordinator;
    const lines = [
      `目标：${board.goal}`, `状态：${boardStatus(board).text}`,
      `工作模式：${backend}`,
      scope ? `工单已完成 ${counts.get(statusLabel.done) ?? 0}/${scope}（不含已取消 ${cancelled}）` : `没有范围内工单${cancelled ? `（已取消 ${cancelled}）` : ''}`,
      ...(counts.size ? [Array.from(counts, ([status, count]) => `${status} ${count}`).join(' / ')] : []),
      ...(groupScope ? [`任务组已验收 ${groups.filter(group => group.status === 'done').length}/${groupScope}（不含已淘汰）`] : []),
      `待处理：${blockedTickets.length} 张阻塞、返工或升级工单 / ${blockedGroups.length} 个阻塞组 / ${blockedPlans.length} 份阻塞 TODO`,
      `工单占用 ${board.tickets.filter(ticket => ticket.active).length} 个（占用不代表作业仍在运行）`,
    ];
    return { empty: noGoal, rows: [
      row('goal', '目标与交付', scope ? `已完成 ${counts.get(statusLabel.done) ?? 0}/${scope} 张工单` : undefined, () => lines),
      row('coord', '协调者', coordination ? `${coordination.member} / ${coordinatorLabel[coordination.state]}` : '尚未登记', () => coordination ? [
        `成员：${coordination.member}`, `登记状态：${coordinatorLabel[coordination.state]}`, '实际活动仅显示本会话可见作业。',
      ] : ['此目标尚未登记协调者。'], coordination?.state === 'stopped' ? 'warning' : undefined),
      ...blockedTickets.map(ticketRow), ...blockedGroups.map(group => ({ ...groupRow(group), key: `group:${group.name}` })),
      ...blockedPlans.map(plan => ({ ...todoRow(plan), key: `todo:${plan.member}` })),
    ] };
  }

  function isolationSummary(): string {
    const counts = new Map<string, number>();
    let fallback = 0;
    const count = (workspace: GroupLease | Assignment) => {
      if (!workspace.cwd) return;
      const name = workspace.isolation?.actualBackend ?? '未知';
      counts.set(name, (counts.get(name) ?? 0) + 1);
      if (workspace.isolation?.fellBack) fallback++;
    };
    for (const group of groups) {
      if (group.lease) count(group.lease);
      group.previousLeases?.forEach(count);
    }
    for (const ticket of board.tickets) {
      if (ticket.active && ticket.active.phase !== 'work') count(ticket.active);
      for (const entry of ticket.history) if (entry.phase !== 'work') count(entry);
    }
    if (!counts.size) return '实际后端：尚无已绑定工作区';
    return `实际后端：${Array.from(counts, ([name, n]) => `${name} × ${n}`).join('、')} / 已记录回退 ${fallback} 次`;
  }

  function branches(): PanelPage {
    if (!goal) return { rows: [], empty: '本地模式没有分支或发布版本。' };
    const isolation = goal.isolation;
    const baseline = row('integration', '集成基线', goal.branch, () => [
      `${backend} 项目：${goal.project}`, `开始时的 main：${goal.main}`, `已验证集成版本：${version(goal)}`,
      ...(goal.publishing ? ['待确认发布：尚无已确认回执。'] : []),
      ...(goal.published ? [`已确认发布至 main：${goal.published}`, '用 /export-team 绝对路径 导出到空目录。'] : []),
      ...(goal.conflictingMain ? [`发布冲突：main 已推进至 ${goal.conflictingMain}`, '保留已验证分支，未标记发布成功。'] : []),
      ...(isolation ? [
        `隔离配置：${isolation.configuredBackend}`, isolationSummary(),
        '逐次回执：查看任务组租约和工单验收记录。',
        `隔离起点：${isolation.parent === 'seed' ? '私有空仓' : '项目仓库'}`,
        ...(isolation.seedReason ? [`空仓原因：${isolation.seedReason}`] : []),
      ] : []),
    ]);
    return { empty: '尚无分支。', rows: [baseline, ...groups.map(group => row(group.name, group.name,
      `${group.revision?.branch ?? '未建分支'} / ${groupStatus(group)}`, () => [
        `状态：${groupStatus(group)}`,
        `来源：${group.source ? version(group.source) : group.revision?.base ?? '首次派发时的最新集成版本'}`,
        `工作分支：${version(group.revision)}`,
        ...(group.revision ? [`分支基点：${group.revision.base}`] : []),
        ...(group.inputs?.length ? [`源版本包含：${group.inputs.join('、')}`] : []),
        ...(group.frozen ? [`验收冻结：${version(group.frozen)}`] : []),
        ...(group.candidate ? [`候选：${version(group.candidate)}`, `合入基点：${group.candidate.base}`] : []),
        ...(group.reason ? [`原因：${group.reason}`] : []),
        ...members(group).flatMap(ticket => {
          const attempts = ticket.active ? [ticket.active, ...ticket.history.toReversed()] : ticket.history.toReversed();
          return attempts.filter(entry => entry.revision).flatMap(entry => [
            '', `${ticket.id}${entry.phase === 'verify' ? ' / 集成候选' : ''}`, ...assignmentDetail(entry),
            ...(entry.phase === 'verify' ? [`合入基点：${entry.revision!.base}`] : []),
          ]);
        }),
      ]))] };
  }

  function reviewPage(): PanelPage {
    const rows: PanelRow[] = [];
    for (const record of reviews(board, lookups().byGroup)) {
      if ('status' in record) {
        const { group, active, frozen, status } = record;
        rows.push(row(`queue:group:${group}`, group, statusLabel[status], () => [
          `任务组：${group}`, `队列状态：${statusLabel[status]}`,
          ...(active ? assignmentDetail(active) : []), ...(frozen ? [`冻结：${version(frozen)}`] : []),
        ], 'accent'));
      } else if ('ticket' in record) {
        const { ticket } = record;
        rows.push(row(`queue:ticket:${ticket.id}`, ticket.id, ticketStatus(ticket), () => [
          `工单：${ticket.id}  ${ticket.title}`, `队列状态：${ticketStatus(ticket)}`,
          ...(ticket.active ? assignmentDetail(ticket.active) : [`审阅角色：${ticket.reviewer}`]),
        ], 'accent'));
      } else {
        const { entry, group } = record;
        const outcome = entry.report ? outcomeLabel[entry.report.outcome] : '已中断';
        rows.push(row(`result:${group ?? entry.id}:${entry.member}`, `${group ?? entry.id} / ${assignmentPhaseLabel[entry.phase]}`,
          `${outcome} / ${entry.member} / v${entry.version}`, () => [
            group ? `任务组：${group} / 工单 ${entry.id}` : `工单：${entry.id}`,
            ...evidence(entry),
            ...(entry.phase === 'verify' && entry.revision ? [`合入基点：${entry.revision.base}`] : []),
          ], outcome === '通过' ? 'success' : 'warning'));
      }
    }
    return { rows, empty: '没有待验收或已记录的审阅、验证。' };
  }

  const byTime = <T extends { at: number }>(items: readonly T[]) => items.map((item, index) => ({ item, index }))
    .sort((left, right) => right.item.at - left.item.at || right.index - left.index);
  const builders: (() => PanelPage)[] = [
    overview,
    () => ({ rows: groups.map(groupRow), empty: goal ? '尚无任务组。' : '本地模式按工单协作，不创建任务组。' }),
    () => ({ rows: (board.todos ?? []).toSorted((a, b) => b.updatedAt - a.updatedAt).map(todoRow), empty: '尚无团队 TODO。' }),
    () => ({ rows: board.tickets.map(ticketRow), empty: '尚无工单。' }),
    branches, reviewPage,
    () => ({ rows: byTime(board.messages ?? []).flatMap(({ item: message, index }) => message.kind !== 'peer' ? [] : [
      row(String(index), `${message.from} → ${message.to}`, `${when(message.at)} / ${message.text}`, () => [
        `发件人：${message.from}`, `收件人：${message.to}`, `时间：${when(message.at)}`, '', message.text,
      ]),
    ]), empty: '尚无团队协作消息。' }),
    () => ({ rows: board.decisions.map((note, index) => row(String(index), `决策 ${index + 1}`, note, () => [note])).reverse(), empty: '尚无决策记录。' }),
    () => ({ rows: byTime(board.reports ?? []).map(({ item: report, index }) => row(String(index), `${report.urgent ? '重要汇报' : '阶段汇报'}  ${when(report.at)}`,
      report.text, () => [`发送时间：${when(report.at)}`, report.urgent ? '重要汇报' : '阶段汇报', '', report.text], report.urgent ? 'warning' : undefined)),
    empty: '尚无发送至主会话的运行汇报。' }),
  ];
  return index => {
    let page = pages.get(index);
    if (!page) {
      page = board.goal.trim() ? builders[index]() : { rows: [], empty: noGoal };
      pages.set(index, page);
    }
    return page;
  };
}
