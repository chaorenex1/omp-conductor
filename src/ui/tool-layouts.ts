import { type CardBlock, type Cell, type Fields, type Join, fields, heading, label, line, list, pathText, revision, text } from './tool-card.ts';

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
  unchanged: '未改变', untouched: '未写入',
};
export const executionStates = { ...states, pending: '待执行', ready: '就绪', submitted: '已交件', rework: '待返工',
  completed: '已完成', accepted: '原生任务已受理，尚未确认入会' };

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

export function facts(rows: [string, string][]): CardBlock[] {
  return rows.flatMap(([key, value]) => value ? [line(`${key}：${value}`)] : []);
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

export function planBlocks(plans: Fields[], args: Fields, expanded: boolean): CardBlock[] {
  const blocks: CardBlock[] = [];
  if (!plans.length) return blocks;
  if (plans.length > 1 || args.all === true) {
    const visible = expanded ? plans : plans.slice(0, 5);
    blocks.push({ kind: 'table', columns: [['成员', 12], ['计划版本', 12], ['完成步骤', 9], ['轮次', 6]], rows: visible.map(plan => {
      const count = counts(plan);
      return [text(plan.member), [revision(plan.revision), plan.historical ? '历史' : ''].filter(Boolean).join(' '),
        count ? `${count.done}/${count.total}` : '未提供', plan.runEpoch ? text(plan.runEpoch) : '未知'];
    }) });
    if (visible.length < plans.length) blocks.push(line(`另有 ${plans.length - visible.length} 份计划`));
    blocks.push(line({ text: '个人计划进度不代表工单完成或文件交付', style: 'dim' }));
    if (!expanded) return blocks;
  }
  for (const plan of plans) {
    const total = counts(plan);
    if (!total) continue;
    blocks.push({ kind: 'progress', title: [text(plan.member), '计划进度'].filter(Boolean).join(' '), ...total });
    const phases = list(plan.list);
    const selected = args.itemId === undefined && args.phase === undefined ? undefined : phases.find(row => {
      const phase = fields(row);
      return args.phase !== undefined && phase.phase === args.phase ||
        args.itemId !== undefined && list(phase.items).some(item => fields(item).itemId === args.itemId);
    });
    const leading = selected && phases.indexOf(selected) >= 3 ? 2 : 3;
    const shown = expanded ? phases : phases.filter((phase, i) => i < leading || phase === selected);
    for (const phaseValue of shown) {
      const phase = fields(phaseValue), items = list(phase.items);
      const completed = items.reduce<number>((sum, item) => sum + (fields(item).status === 'completed' ? 1 : 0), 0);
      blocks.push(heading(`${text(phase.phase) || '未命名阶段'}  ${completed}/${items.length}`));
      const pin = args.itemId === undefined ? -1 : items.findIndex(item => fields(item).itemId === args.itemId);
      const steps = expanded ? items : items.filter((_item, i) => i < (pin >= 4 ? 3 : 4) || i === pin);
      for (const [index, value] of steps.entries()) {
        const item = fields(value), status = text(item.status);
        const task = [label(stepStates, status), text(item.task ?? value)].filter(Boolean).join('  ');
        const glyph = status === 'abandoned' ? 'status.disabled' : status === 'completed' ? 'checkbox.checked' :
          status === 'in_progress' ? 'status.running' : status === 'blocked' ? 'status.warning' : 'checkbox.unchecked';
        const style = status === 'completed' ? 'success strike' : status === 'in_progress' ? 'accent' : status === 'blocked' ? 'warning' : 'muted';
        blocks.push({ kind: 'line', cell: { text: task, icon: glyph, style }, branch: index === steps.length - 1 ? 'tree.last' : 'tree.branch', wrap: true });
        if (item.reason && (expanded || status === 'blocked' || status === 'abandoned')) {
          blocks.push(line({ text: `原因：${text(item.reason)}`, style: 'muted' }, 4));
        }
      }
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
    else if (group.purpose || group.reason) blocks.push(line([text(group.purpose), text(group.reason)].filter(Boolean).join(' · ')));
  }
  const tickets = list(data.tickets);
  if (args.id && tickets.length === 1) {
    const ticket = fields(tickets[0]);
    blocks.push(...ticketBlocks(ticket));
  }
  if (executions.length) {
    const activeTools = new Map<string, string>();
    for (const value of tasks) {
      const task = fields(value);
      if (task.stale || task.status !== 'running' || !task.currentTool || !task.executionId || !task.attemptId) continue;
      activeTools.set(`${text(task.executionId)}\0${text(task.attemptId)}`, text(task.currentTool));
    }
    const visible = expanded ? executions : executions.slice(0, 4);
    blocks.push({ kind: 'table', columns: [['成员', 10], ['分组', 8], ['执行状态', 18], ['当前工具', 8]], rows: visible.map(value => {
      const row = fields(value), active = fields(row.active), status = text(row.status);
      const tool = active.stale || !active.attemptId ? undefined : activeTools.get(`${text(row.executionId)}\0${text(active.attemptId)}`);
      return [text(row.name ?? active.member ?? row.executionId), groupNames.get(text(row.groupId)) ?? text(row.groupId),
        statusCell(status, status === 'accepted' ? '已受理，尚未确认入会' : label(executionStates, status)), tool ?? '未记录'];
    }) });
    if (visible.length < executions.length) blocks.push(line(`另有 ${executions.length - visible.length} 条实际执行记录`));
  }
  return blocks;
}

export function ticketBlocks(ticket: Fields): CardBlock[] {
  return [
    ...facts([['负责人', text(ticket.assignee)], ['分组', text(ticket.groupId)], ['依赖', list(ticket.depends).map(text).join(', ')]]),
    ...facts([['说明', text(ticket.brief)], ['进度', text(ticket.progress)], ['取消原因', text(ticket.reason)]]),
    ...(ticket.recordStatus === 'cancelled' ? [line({ text: '仅取消工单记录，不代表原生作业已取消', style: 'dim' })] : []),
  ];
}

export function groupBlocks(group: Fields): CardBlock[] {
  return facts([['分组', text(group.name ?? group.groupId)], ['分组状态', label(states, text(group.state))], ['目的', text(group.purpose)],
    ['成员配置', Array.isArray(group.memberNames) ? group.memberNames.map(text).join(', ') || '无' : ''], ['原因', text(group.reason)],
    ['保存的虚拟版本', group.kind ? text(group.head) : ''], ['分支起点', text(group.fork)], ['已合入主线的分支版本', text(group.pushedHead)],
    ['成果状态', group.pendingMerge ? '已保存，尚未合入主线' : '']]);
}

export function fileBlocks(paths: unknown[], state: string, status: string, expanded: boolean): CardBlock[] {
  const visible = expanded ? paths : paths.slice(0, 5);
  const blocks: CardBlock[] = visible.length ? [{ kind: 'table', columns: [['路径', 16], ['状态', 14]], rows: visible.map(path => [
    { text: pathText(path), icon: 'icon.file' }, statusCell(state, status),
  ]) }] : [];
  if (visible.length < paths.length) blocks.push(line(`另有 ${paths.length - visible.length} 个路径`));
  return blocks;
}

export function changeBlocks(items: unknown[], expanded: boolean) {
  const rows: Cell[][] = [];
  const paths = new Set<string>();
  for (const value of items) {
    const row = fields(value), conflict = fields(row.conflict), kind = text(row.kind ?? row.state);
    const status = label(fileStates, kind);
    const rowPaths = list(row.paths ?? conflict.paths);
    const reason = text(conflict.reason ?? row.reason ?? row.summary);
    const add = (path: string) => {
      if (path) paths.add(path);
      rows.push([path ? { text: path, icon: 'icon.file' } : text(row.groupId) || '未提供路径', statusCell(kind, status),
        reason || (row.targetRev ? `目标 ${text(row.targetRev)}` : '')]);
    };
    if (rowPaths.length) for (const path of rowPaths) add(pathText(path));
    else add(pathText(row.path));
  }
  const visible = expanded ? rows : rows.slice(0, 5);
  const blocks: CardBlock[] = visible.length ? [{ kind: 'table', columns: [['路径', 16], ['状态', 12], ['说明', 16]], rows: visible }] : [];
  if (visible.length < rows.length) blocks.push(line(`另有 ${rows.length - visible.length} 条记录`));
  return { count: paths.size, blocks };
}

export function projectBlocks(data: Fields, args: Fields, expanded: boolean): CardBlock[] {
  const plan = fields(data.goalPlan), blocks: CardBlock[] = [];
  if (data.targetRef || data.head) blocks.push(...facts([['跟踪引用', text(data.targetRef)], ['起点提交', text(data.head)]]),
    line({ text: '启动时记录的 Git 起点，不代表当前分支状态', style: 'dim' }));
  const latest = fields(list(data.history).at(-1));
  if (args.action === 'update' && args.revision !== undefined && plan.revision !== undefined) {
    blocks.push(line(`目标版本：${revision(args.revision)} 至 ${revision(plan.revision)}`));
  }
  for (const [title, values] of [['全局约束', list(plan.constraints)], ['排除项', list(plan.exclusions)],
    ['新增约束', args.action === 'update' ? list(args.constraints) : []], ['移除约束', list(args.removeConstraints)],
    ['新增排除项', args.action === 'update' ? list(args.exclusions) : []], ['移除排除项', list(args.removeExclusions)],
    ['移除条件', list(args.removeConditions)]] as const) {
    if (values.length) blocks.push(...facts([[title, values.slice(0, expanded ? values.length : 3).map(text).join('；')]]));
  }
  if (data.nextDetailOffset !== undefined || fields(data.initialization).nextDetailOffset !== undefined) {
    blocks.push(line(`下页偏移：${text(data.nextDetailOffset ?? fields(data.initialization).nextDetailOffset)}`));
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
  const evidence = list(raw);
  if (!evidence.length) return [];
  const visible = expanded ? evidence : evidence.slice(0, 2);
  const blocks = [heading(label), ...visible.flatMap(value => text(value) ? [{ kind: 'line' as const,
    cell: expanded && typeof value === 'string' ? value : text(value), inset: 2, wrap: true }] : [])];
  if (visible.length < evidence.length) blocks.push(line(`另有 ${evidence.length - visible.length} 条证据`, 2));
  return blocks;
}

export function reportBlocks(data: Fields, report: Fields, join: Join, expanded: boolean): CardBlock[] {
  const rows: CardBlock[] = [...evidenceBlocks('报告证据（协调者陈述）', report.evidence, expanded)];
  const feedback = fields(Array.isArray(report.feedback) ? report.feedback.at(-1) : report.feedback);
  rows.push(...evidenceBlocks('Main 意见依据', feedback.evidence, expanded));
  const tasks = list(data.ompTasks ?? report.ompTasks), omitted = data.ompTasksOmitted ?? report.ompTasksOmitted;
  if (tasks.length) {
    rows.push(heading(data.ompTasks ? '当前工具活动' : '报告时的工具活动'));
    rows.push({ kind: 'table', columns: [['成员', 12], ['状态', 10], ['工具', 10]], rows: tasks.slice(0, expanded ? undefined : 4).map(value => {
      const task = fields(value), status = text(task.status);
      return [text(task.member), statusCell(task.stale ? 'stale' : status, task.stale ? '历史作业' : label(executionStates, status)),
        !task.stale && task.status === 'running' ? text(task.currentTool) : ''];
    }) });
  }
  if (omitted || !expanded && tasks.length > 4) rows.push(line('另有工具活动'));
  if (data.changedSinceReport) rows.push(line(join('报告不是当前快照', revision(report.revision))));
  return rows;
}
