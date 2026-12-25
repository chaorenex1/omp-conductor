import type { Board, LayerGoal, Ticket, WorkGroup } from './model.ts';

export function groupOf(board: Board, name?: string) {
  const group = board.layer?.groups?.find(g => g.name === name);
  if (!group) throw new Error(`请先创建 LayerFS 任务组：${name ?? '缺少 group'}`);
  return group;
}

export function membersOf(board: Board, name: string) {
  return board.tickets.filter(t => t.group === name && t.status !== 'cancelled');
}

export function addGroup(layer: LayerGoal, name: string, from?: string, at?: string) {
  if (!/^[a-z][a-z0-9-]{0,30}$/.test(name) || ['main', 'integration'].includes(name)) {
    throw new Error('组名需要小写字母开头，最长 31 字符，只能包含小写字母、数字和连字符；main 和 integration 保留。');
  }
  const groups = layer.groups!;
  if (groups.some(g => g.name === name)) throw new Error(`任务组已存在：${name}`);
  const group: WorkGroup = { name, status: 'open' };
  if (at !== undefined && !/^[a-f0-9]{66}$/.test(at)) throw new Error('请指定完整 LayerFS Commit。');
  // An explicit source is pinned now. An implicit source waits for prerequisites to integrate.
  if (from !== undefined || at !== undefined) {
    const parent = groups.find(g => g.name === from);
    const source = from === 'main' ? { branch: 'main', head: layer.main }
      : from === undefined || from === 'integration' ? layer : parent?.revision;
    if (!source) throw new Error(`来源任务组没有可用分支：${from}`);
    group.source = { branch: source.branch, head: at ?? source.head };
    // Pin provenance with the tree. An arbitrary historical commit need not contain even the parent's base.
    const pin = group.source.head;
    group.inputs = pin === layer.head ? groups.filter(g => g.status === 'done').map(g => g.name)
      : pin === parent?.revision?.head || pin === parent?.revision?.base ? parent.inputs ?? [] : [];
  }
  groups.push(group);
}

export function discardGroup(board: Board, name: string, reason: string) {
  const group = groupOf(board, name);
  const tickets = membersOf(board, name);
  if (group.status === 'done' || group.status === 'discarded' || tickets.some(t => t.active)) {
    throw new Error('任务组已终结或仍有成员在执行，不能淘汰。');
  }
  const ids = new Set(tickets.map(t => t.id));
  const dependent = board.tickets.find(t => t.group !== name && t.status !== 'cancelled' && t.depends.some(id => ids.has(id)));
  if (dependent) throw new Error(`工单 ${dependent.id} 仍依赖该组，不能淘汰。`);
  for (const ticket of tickets) {
    ticket.status = 'cancelled';
    ticket.reason = reason;
  }
  group.status = 'discarded';
  group.reason = reason;
  board.decisions.push(`淘汰 ${name}，保留历史，不集成：${reason}`);
}

// A ticket DAG can still contain a cycle when all tickets in a group must be accepted together.
export function checkGroupDependencies(board: Board, name: string, dependencies: string[]) {
  const group = groupOf(board, name);
  if (group.status !== 'open' || group.frozen) throw new Error(`任务组 ${name} 已冻结或终结。`);
  const byId = new Map(board.tickets.map(t => [t.id, t]));
  const otherGroups = dependencies.map(id => byId.get(id)!).filter(t => t.group !== name);
  if ((group.source || group.revision) && otherGroups.some(t => !group.inputs?.includes(t.group!))) {
    throw new Error('无法确认该版本包含跨组依赖，请从已集成上游成果的版本创建任务组。');
  }
  const pending = otherGroups.map(t => t.group!);
  const seen = new Set<string>();
  while (pending.length) {
    const next = pending.pop()!;
    if (next === name) throw new Error('任务组之间的依赖构成循环。');
    if (seen.has(next)) continue;
    seen.add(next);
    for (const t of membersOf(board, next)) for (const id of t.depends) pending.push(byId.get(id)!.group!);
  }
}

export function reviewTarget(board: Board, group: WorkGroup) {
  const tickets = membersOf(board, group.name);
  const target = tickets.find(t => t.access === 'produce') ?? tickets[0];
  if (!target || !group.revision || group.pending || tickets.some(t => t.active)) {
    throw new Error(`任务组 ${group.name} 尚未全部交件或存在未确认的提交。`);
  }
  if (group.status === 'open' && tickets.every(t => t.status === 'submitted')) {
    group.frozen ??= { ...group.revision };
    group.status = 'reviewing';
  } else if (group.status === 'approved' && target.status === 'approved') {
    group.status = 'verifying';
  } else throw new Error(`任务组 ${group.name} 尚未全部交件或不能重复验收。`);
  return target;
}

export function groupScope(board: Board, target: Ticket): Ticket {
  const resources = membersOf(board, target.group!).flatMap(t => t.access === 'produce' ? t.resources : []);
  return { ...target, id: target.group!, access: resources.length ? 'produce' : 'inspect', resources };
}

export function recordCommit(group: WorkGroup, parent: string, head: string) {
  const revision = group.revision!;
  if (parent === head || head === revision.head) return;
  if (parent !== revision.head) {
    const pending = group.pending ??= {};
    if (pending[parent] && pending[parent] !== head) throw new Error('分支提交链出现分叉。');
    pending[parent] = head;
    return;
  }
  revision.head = head;
  while (group.pending?.[revision.head]) {
    const next = group.pending[revision.head];
    delete group.pending[revision.head];
    revision.head = next;
  }
  if (group.pending && !Object.keys(group.pending).length) delete group.pending;
}

// Existing LayerFS goals used one branch per ticket. Preserve their actual branches and review pins.
export function restoreGroups(board: Board) {
  const layer = board.layer!;
  layer.groups = board.tickets.map(t => {
    const name = t.group = t.id.toLowerCase();
    const last = t.active ?? t.history.at(-1);
    const submitted = t.history.findLast(h => h.report?.outcome === 'submit' && h.version === t.version)?.revision;
    const revision = submitted ?? t.active?.revision ?? t.history.findLast(h => h.phase === 'work')?.revision;
    if (t.active) t.active.group = name;
    const status = t.status === 'cancelled' ? 'discarded' : t.status === 'blocked' && last?.phase !== 'work' ? 'blocked'
      : t.status === 'reviewing' || t.status === 'verifying' || t.status === 'approved' || t.status === 'done' ? t.status : 'open';
    return { name, status, revision, frozen: submitted };
  });
}
