import { type CardBlock, type Cell, type Fields, type Join, fields, heading, line, list, pathText, revision, text } from './tool-card.ts';
import { safeText } from './text.ts';

export const recordStates = { pending: '待办', in_progress: '执行中', blocked: '阻塞', completed: '完成', cancelled: '取消' };
export const states = {
  accepted: '已受理', prepared: '基线已就绪', initialization_required: '需要初始化',
  baseline_unavailable: '无启动基线', uncreated: '目标未登记', current: '当前目标', completed: '已登记目标完成',
  planning: '规划中', active: '活跃', running: '执行中', draining: '正在排空', paused: '已暂停', discarded: '已退役',
  done: '实际工作已完成', cancelled: '已取消', recovery_required: '需要恢复', conflict: '存在冲突',
  succeeded: '操作成功', failed: '失败', blocked: '阻塞', stale: '证据已过期',
  aborted: '已中止', aborted_partial: '部分应用后中止', passed: '检查通过', published: '已记录发布',
  no_change: '未改变工作树文件', reserved: '尚未启动', starting: '尚未确认启动', unknown: '启动结果未知',
  pending: '待结清', applying: '正在应用',
};
const stepStates = { ...recordStates, abandoned: '已撤销' };
const fileStates = {
  saved: '草稿', reverted: '已撤销', published: '已发布', external: '外部变更', pending: '等待同步', synced: '已同步',
  conflict: '内容冲突', 'stale-write': '版本过期', ready: '输入就绪', outdated: '输入过期', blocked: '输入受阻',
  receipted: '已记录回执', unknown: '结果待核实', 'not-started': '尚未写入', not_started: '未写入', applied: '已写入',
  unchanged: '未改变', untouched: '未写入', failed: '失败', error: '失败', aborted: '已中止',
  aborted_partial: '部分写入后中止', recovery_required: '需要恢复',
};
const fileConflictTypes: Readonly<Record<string, string>> = {
  overlap: '内容重叠', binary: '二进制内容冲突', 'delete-modify': '删除与编辑冲突', move: '移动冲突',
  occupied: '路径已被占用', structure: '目录结构冲突', ambiguous: '改动范围不明确', budget: '超出合并限额',
  authority: '写入范围冲突', replay: '改动无法重放', identity: '文件身份冲突',
};
const roleSources: Readonly<Record<string, string>> = { project: '项目', user: '全局', bundled: '内置' };
export const executionStates = { ...states, pending: '待执行', ready: '就绪', submitted: '已交件', rework: '待返工',
  completed: '已完成', accepted: '原生任务已受理，尚未确认入会', idle: '空闲', parked: '已停驻', stopped: '已停止',
  stopping: '正在停止', offline: '离线', released: '已释放', sealed: '已结算', interrupted: '已中断' };

function statusCell(key: string, value: string): Cell {
  if (!value) return '';
  if (['completed', 'done', 'succeeded', 'passed', 'published', 'synced', 'ready', 'applied'].includes(key)) {
    return { text: value, style: 'success', icon: 'status.success' };
  }
  if (['failed', 'error', 'aborted', 'aborted_partial'].includes(key)) return { text: value, style: 'error', icon: 'status.error' };
  if (['blocked', 'conflict', 'stale', 'stale-write', 'outdated', 'unknown', 'paused', 'recovery_required'].includes(key)) {
    return { text: value, style: 'warning', icon: 'status.warning' };
  }
  if (['running', 'applying', 'in_progress', 'active', 'starting'].includes(key)) return { text: value, style: 'accent', icon: 'status.running' };
  return { text: value, style: 'muted', icon: 'status.shadowed' };
}

function knownLabel(names: Readonly<Record<string, string>>, key: string, fallback = '') {
  return Object.hasOwn(names, key) ? names[key]! : key ? fallback : '';
}

export function roleSourceLabel(value: unknown) {
  return knownLabel(roleSources, text(value), '来源未识别');
}

export function facts(rows: [string, string][]): CardBlock[] {
  return rows.flatMap(([key, value]) => value ? [line(key ? `${key}：${value}` : value)] : []);
}

function counts(plan: Fields): { done: number; total: number } | undefined {
  if (!Array.isArray(plan.list)) return;
  let done = 0, total = 0;
  for (const phase of plan.list) {
    const items = list(fields(phase).items);
    total += items.length;
    for (const item of items) if (fields(item).status === 'completed') done++;
  }
  return { done, total };
}

function stepBlocks(items: unknown[], blocks: CardBlock[], expanded: boolean) {
  for (const [index, value] of items.entries()) {
    const item = fields(value), status = text(item.status);
    const task = [knownLabel(stepStates, status, '状态未识别'), text(item.task ?? value)].filter(Boolean).join('  ');
    const glyph = status === 'abandoned' ? 'status.disabled' : status === 'completed' ? 'checkbox.checked' :
      status === 'in_progress' ? 'status.running' : status === 'blocked' ? 'status.warning' : 'checkbox.unchecked';
    const style = status === 'completed' ? 'success strike' : status === 'in_progress' ? 'accent' : status === 'blocked' ? 'warning' : 'muted';
    blocks.push({ kind: 'line', cell: { text: task, icon: glyph, style },
      branch: index === items.length - 1 ? 'tree.last' : 'tree.branch', inset: 2 });
    const reason = text(item.reason);
    if (reason && (expanded || status === 'blocked' || status === 'abandoned')) {
      blocks.push(line({ text: `原因：${reason}`, style: 'muted' }, 4));
    }
  }
}

export function planBlocks(plans: Fields[], args: Fields, expanded: boolean): CardBlock[] {
  const blocks: CardBlock[] = [];
  if (!plans.length) return blocks;
  const team = plans.length > 1 || args.all === true;
  if (team) {
    const visible = expanded ? plans : plans.slice(0, 5);
    const columns: [string, number][] = [['成员', 10], ['计划版本', 9], ['完成步骤', 8], ['轮次', 6]];
    blocks.push({ kind: 'table', columns, rows: visible.map(plan => {
      const count = counts(plan);
      return [{ text: text(plan.member) || '未记录成员', style: 'strong' },
        [revision(plan.revision), plan.historical ? '历史' : ''].filter(Boolean).join(' · '),
        count ? `${count.done} / ${count.total}` : '未提供', text(plan.runEpoch || undefined) || '未知'];
    }) });
    if (visible.length < plans.length) blocks.push(line(`另有 ${plans.length - visible.length} 份计划`));
    blocks.push(line({ text: '个人计划进度不代表工单完成或文件交付', style: 'dim' }));
    if (!expanded) return blocks;
  }
  for (const plan of plans) {
    if (!Array.isArray(plan.list)) continue;
    if (team) blocks.push(heading([text(plan.member) || '未记录成员', revision(plan.revision), plan.historical ? '历史计划' : ''].filter(Boolean).join(' · ')));
    else {
      const total = counts(plan);
      if (total) blocks.push({ kind: 'progress', title: '计划进度', ...total });
    }
    const phases = plan.list;
    const itemId = args.itemId;
    const phaseName = typeof args.phase === 'string' ? args.phase.trim() : undefined;
    const selected = itemId === undefined && phaseName === undefined ? undefined : phases.find(row => {
      const phase = fields(row);
      return phaseName !== undefined && phase.phase === phaseName ||
        itemId !== undefined && list(phase.items).some(item => fields(item).itemId === itemId);
    });
    if (!expanded && selected) {
      const phase = fields(selected), items = list(phase.items);
      const append = args.op === 'append' ? list(args.items).map(item => text(item).trim()) : [];
      const added = append.length ? items.slice(-append.length) : [];
      const appendMatches = added.length > 0 && added.length === append.length &&
        added.every((item, i) => fields(item).task === append[i]);
      const steps = appendMatches ? added : itemId !== undefined ? items.filter(item => fields(item).itemId === itemId) : [];
      if (steps.length) {
        const remaining = items.reduce<number>((sum, item) => {
          const status = fields(item).status;
          return sum + (status === 'pending' || status === 'in_progress' || status === 'blocked' ? 1 : 0);
        }, 0);
        blocks.push(heading(`${text(phase.phase) || '未命名阶段'}  ·  ${remaining ? `剩余 ${remaining} 步` : '无待执行步骤'}`));
        stepBlocks(steps.slice(0, 4), blocks, false);
        if (steps.length > 4) blocks.push(line(`另有 ${steps.length - 4} 步`, 2));
        continue;
      }
    }
    const shown = expanded ? phases : phases.slice(0, 3);
    for (const phaseValue of shown) {
      const phase = fields(phaseValue), items = list(phase.items);
      const completed = items.reduce<number>((sum, item) => sum + (fields(item).status === 'completed' ? 1 : 0), 0);
      blocks.push(heading(`${text(phase.phase) || '未命名阶段'}  ${completed}/${items.length}`));
      const steps = expanded ? items : items.slice(0, 4);
      stepBlocks(steps, blocks, expanded);
      if (steps.length < items.length) blocks.push(line(`另有 ${items.length - steps.length} 步`, 2));
    }
    if (shown.length < phases.length) blocks.push(line(`另有 ${phases.length - shown.length} 个阶段`));
  }
  return blocks;
}

export function boardBlocks(data: Fields, args: Fields, expanded: boolean): CardBlock[] {
  const blocks: CardBlock[] = [];
  const groups = list(data.groups), executions = list(data.executions), tasks = list(data.ompTasks);
  const groupNames = new Map<string, string>();
  for (const value of groups) {
    const group = fields(value);
    groupNames.set(text(group.groupId), text(group.name ?? group.groupId));
  }
  if (args.groupId && groups.length === 1) {
    const group = fields(groups[0]);
    if (expanded || !executions.length) blocks.push(...groupBlocks(group));
    else blocks.push(...facts([['目的', text(group.purpose)], ['原因', text(group.reason)]]));
  }
  const tickets = list(data.tickets);
  if (args.id && tickets.length === 1) {
    const ticket = fields(tickets[0]);
    blocks.push(...ticketBlocks(ticket, groupNames.get(text(ticket.groupId))));
  }
  if (executions.length) {
    const activeTools = new Map<string, string>();
    for (const value of tasks) {
      const task = fields(value);
      if (task.stale || task.status !== 'running' || !task.currentTool || !task.executionId || !task.attemptId) continue;
      activeTools.set(`${text(task.executionId)}\0${text(task.attemptId)}`, text(task.currentTool));
    }
    const visible = expanded ? executions : executions.slice(0, 4);
    blocks.push({ kind: 'table', columns: [['成员', 8], ['分组', 6], ['执行状态', 12], ['当前工具', 8]], rows: visible.map(value => {
      const row = fields(value), active = fields(row.active), status = text(row.status);
      const tool = status === 'running' && !active.stale && active.attemptId ?
        activeTools.get(`${text(row.executionId)}\0${text(active.attemptId)}`) : undefined;
      return [{ text: text(row.name ?? active.member) || '未记录成员', style: 'strong' }, groupNames.get(text(row.groupId)) ?? text(row.groupId),
        statusCell(status, status === 'accepted' ? '已受理，尚未确认入会' : knownLabel(executionStates, status, '状态未识别')), tool ?? '未记录'];
    }) });
    if (visible.length < executions.length) blocks.push(line(`另有 ${executions.length - visible.length} 条实际执行记录`));
    if (!expanded && (args.groupId || args.executionId || args.id)) {
      let shown = 0;
      for (const value of visible) {
        const row = fields(value), active = fields(row.active);
        if (row.status !== 'blocked') continue;
        const recent = fields(list(row.history).at(-1)), report = fields(recent.report);
        const historical = !row.active && !recent.stale ? text(recent.reason ?? (report.outcome === 'blocked' ? report.summary : undefined)) : '';
        const reason = text(row.reason ?? active.reason) || historical;
        if (!reason) continue;
        const member = text(row.name ?? active.member);
        blocks.push(line({ text: `${member ? `${member} · ` : ''}阻塞：${reason}`, style: 'warning' }));
        if (++shown === 2) break;
      }
    }
  }
  return blocks;
}

export function ticketBlocks(ticket: Fields, groupName = text(ticket.groupId)): CardBlock[] {
  const brief = text(ticket.brief);
  return [
    ...facts([['', brief === text(ticket.title) ? '' : brief], ['负责人', text(ticket.assignee)], ['分组', groupName],
      ['依赖', list(ticket.depends).map(text).filter(Boolean).join('、')], ['进度', text(ticket.progress)],
      ['取消原因', ticket.recordStatus === 'cancelled' ? text(ticket.reason) : '']]),
    ...(ticket.recordStatus === 'cancelled' ? [line({ text: '仅取消工单记录，不代表原生作业已取消', style: 'dim' })] : []),
  ];
}

export function groupBlocks(group: Fields): CardBlock[] {
  return facts([['分组', text(group.name ?? group.groupId)], ['分组状态', knownLabel(states, text(group.state), '状态未识别')],
    ['目的', text(group.purpose)],
    ['成员配置', Array.isArray(group.memberNames) ? group.memberNames.map(text).filter(Boolean).join('、') || '未配置成员' : ''],
    ['原因', text(group.reason)], ['保存的虚拟版本', group.kind ? text(group.head) : ''],
    ['分支起点', text(group.fork)], ['已合入虚拟主线的分支版本', text(group.pushedHead)],
    ['成果状态', group.pendingMerge === true ? '已保存，尚未合入主线' : '']]);
}

export function roleBlocks(roles: unknown[], expanded: boolean): CardBlock[] {
  const visible = expanded ? roles : roles.slice(0, 4);
  const blocks: CardBlock[] = [];
  if (visible.length) blocks.push({ kind: 'table', columns: [['角色', 10], ['来源', 6], ['声明工具', 10]], rows: visible.map(value => {
    const role = fields(value);
    return [{ text: text(role.name), style: 'strong' }, roleSourceLabel(role.source),
      Array.isArray(role.tools) ? role.tools.map(text).filter(Boolean).join('、') || '无声明' : '未提供'];
  }) });
  if (visible.length < roles.length) blocks.push(line(`另有 ${roles.length - visible.length} 个角色`));
  if (roles.length) blocks.push(line({ text: '角色定义不代表会话中实际启用的工具', style: 'dim' }));
  return blocks;
}

export function fileBlocks(paths: unknown[], state: string, status: string, expanded: boolean): CardBlock[] {
  const rows: Cell[][] = [];
  let omitted = 0;
  for (const value of paths) {
    const path = pathText(value);
    if (!path) continue;
    if (expanded || rows.length < 5) rows.push([{ text: path, icon: 'icon.file' }, statusCell(state, status)]);
    else omitted++;
  }
  const blocks: CardBlock[] = rows.length ? [{ kind: 'table', columns: [['路径', 14], ['状态', 12]], rows }] : [];
  if (omitted) blocks.push(line(`另有 ${omitted} 个路径`));
  return blocks;
}

export function changeBlocks(items: unknown[], expanded: boolean) {
  const rows: Cell[][] = [];
  const paths = new Set<string>();
  let omitted = 0;
  for (const value of items) {
    const row = fields(value), conflict = fields(row.conflict), kind = text(row.kind ?? row.state);
    const status = knownLabel(fileStates, kind, '状态未识别');
    const rowPaths = list(row.paths ?? conflict.paths);
    const scope = text(conflict.scope ?? row.scope);
    const conflictType = text(conflict.kind ?? row.conflictKind);
    const reason = [scope === 'main' ? '虚拟主线' : scope === 'draft' ? '分支草稿' : '',
      knownLabel(fileConflictTypes, conflictType), text(conflict.reason ?? row.reason ?? row.summary)].filter(Boolean).join(' · ');
    const add = (path: string) => {
      if (path) paths.add(path);
      if (!expanded && rows.length >= 5) { omitted++; return; }
      rows.push([path ? { text: path, icon: 'icon.file' } : text(row.groupId) || '未提供路径', statusCell(kind, status),
        reason || (row.targetRev ? `目标版本 ${text(row.targetRev)}` : '')]);
    };
    if (rowPaths.length) for (const path of rowPaths) add(pathText(path));
    else add(pathText(row.path));
  }
  const blocks: CardBlock[] = [];
  if (rows.length) {
    const columns: [string, number][] = [['路径', 14], ['状态', 10]];
    if (rows.some(row => row[2])) columns.push(['说明', 12]);
    blocks.push({ kind: 'table', columns, rows });
  }
  if (omitted) blocks.push(line(`另有 ${omitted} 条记录`));
  return { count: paths.size, blocks };
}

export function projectBlocks(data: Fields, args: Fields, expanded: boolean): CardBlock[] {
  const plan = fields(data.goalPlan), blocks: CardBlock[] = [];
  if (data.targetRef || data.head) {
    if (expanded) blocks.push(...facts([['跟踪引用', text(data.targetRef)], ['起点提交', data.head === null ? '尚无提交' : text(data.head)]]));
    blocks.push(line({ text: '启动时记录的 Git 起点，不代表当前分支状态', style: 'dim' }));
  }
  const latest = fields(list(data.history).at(-1));
  if (args.action === 'update' && args.revision !== undefined && plan.revision !== undefined) {
    blocks.push(line(`目标版本：${revision(args.revision)} 至 ${revision(plan.revision)}`));
  }
  for (const [title, values] of [['全局约束', list(plan.constraints)], ['排除项', list(plan.exclusions)],
    ['新增约束', args.action === 'update' ? list(args.constraints) : []], ['移除约束', list(args.removeConstraints)],
    ['新增排除项', args.action === 'update' ? list(args.exclusions) : []], ['移除排除项', list(args.removeExclusions)],
    ['移除条件', list(args.removeConditions)], ['待澄清问题', list(plan.openIssues)]] as const) {
    const shown = (expanded ? values : values.slice(0, 3)).map(text).filter(Boolean);
    if (shown.length) blocks.push(...facts([[title, shown.join('；')]]));
    if (!expanded && values.length > 3) blocks.push(line({ text: `另有 ${values.length - 3} 项${title}`, style: 'dim' }, 2));
  }
  if (args.action === 'history' && list(latest.conditionChanges).length) {
    blocks.push(heading('最新版本的条件变更'));
    for (const raw of list(latest.conditionChanges).slice(0, expanded ? undefined : 3)) {
      const change = fields(raw);
      blocks.push(line([text(change.id), change.revision === undefined ? '移除' : change.previousRevision === undefined ? '新增' : '修订',
        revision(change.revision ?? change.previousRevision)].filter(Boolean).join('  '), 2));
    }
  }
  return blocks;
}

export function evidenceBlocks(label: string, raw: unknown, expanded: boolean): CardBlock[] {
  const items = typeof raw === 'string' ? [raw] : list(raw);
  const blocks: CardBlock[] = [];
  let shown = 0, omitted = 0;
  for (const value of items) {
    if (typeof value !== 'string') continue;
    const evidence = expanded ? safeText(value).trim() : text(value);
    if (!evidence) continue;
    if (!expanded && shown >= 2) { omitted++; continue; }
    if (shown++ === 0) blocks.push(heading(label));
    for (const row of evidence.split('\n')) blocks.push(line(row, 2));
  }
  if (omitted) blocks.push(line(`另有 ${omitted} 条证据`, 2));
  return blocks;
}

export function reportBlocks(data: Fields, report: Fields, join: Join, expanded: boolean): CardBlock[] {
  const rows: CardBlock[] = [];
  const current = Array.isArray(data.ompTasks);
  const tasks = list(current ? data.ompTasks : report.ompTasks), omitted = (current ? data.ompTasksOmitted : report.ompTasksOmitted);
  if (tasks.length) {
    rows.push(heading(current ? '当前工具活动' : '报告时的工具活动'));
    const columns: [string, number][] = [['成员', 10], ['状态', 8], ['当前工具', 8]];
    if (expanded && tasks.some(task => typeof fields(task).toolCount === 'number')) columns.push(['记录调用数', 10]);
    rows.push({ kind: 'table', columns, rows: tasks.slice(0, expanded ? undefined : 4).map(value => {
      const task = fields(value), status = text(task.status);
      return [{ text: text(task.member), style: 'strong' },
        statusCell(task.stale ? 'stale' : status, task.stale ? '历史作业' : knownLabel(executionStates, status, '状态未识别')),
        !task.stale && status === 'running' ? text(task.currentTool) : '', text(task.toolCount)];
    }) });
  }
  const missing = (typeof omitted === 'number' ? omitted : 0) + (expanded ? 0 : Math.max(0, tasks.length - 4));
  if (missing) rows.push(line({ text: `另有 ${missing} 条工具活动`, style: 'dim' }));
  if (data.changedSinceReport) rows.push(line({ text: join('报告不是当前快照', revision(report.revision)), style: 'dim' }));
  if (expanded) {
    rows.push(...evidenceBlocks('报告证据（协调者陈述）', report.evidence, true));
    const feedback = Array.isArray(report.feedback) ? report.feedback : [report.feedback];
    for (let i = feedback.length - 1; i >= 0; i--) {
      const item = fields(feedback[i]);
      const decision = item.decision === 'adjust' ? '主会话建议依据' : item.decision === 'confirm' ? '主会话确认依据' : '主会话意见依据';
      rows.push(...evidenceBlocks(feedback.length > 1 ? `${decision}（第 ${i + 1} 条意见）` : decision, item.evidence, true));
    }
  }
  return rows;
}
