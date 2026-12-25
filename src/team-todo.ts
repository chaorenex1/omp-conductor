import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';
import type { Board, Store, TeamPhase } from './model.ts';
import { active } from './policy.ts';
import { prompt } from './prompts.ts';

type Item = TeamPhase['items'][number];
type Target = { task?: string | string[]; items?: string[]; phase?: string };
const defaultPhase = 'Tasks';

function isClosed(item: Item) {
  return item.status === 'completed' || item.status === 'abandoned';
}

export function assertPlanComplete(board: Board, member: string): void {
  const plan = board.todos?.find(candidate => candidate.member === member);
  if (!plan?.list.some(phase => phase.items.length)) {
    throw new Error(`成员 ${member} 尚无有效的团队 TODO，请先建立计划。`);
  }
  for (const phase of plan.list) {
    for (const item of phase.items) {
      if (!isClosed(item)) {
        throw new Error(`成员 ${member} 的团队 TODO 尚未结束：${item.task}${item.reason ? `（${item.reason}）` : ''}。`);
      }
    }
  }
}

function required(value: string | undefined, field: string) {
  if (!value?.trim()) throw new Error(`请提供非空的 ${field}。`);
  return value;
}

function pending(items: string[] | undefined, seen: Set<string>): Item[] {
  if (!items?.length) throw new Error('请提供非空的 items 列表。');
  return items.map(task => {
    required(task, '任务名称');
    if (seen.has(task)) throw new Error(`TODO 任务名称重复：${task}。`);
    seen.add(task);
    return { task, status: 'pending' };
  });
}

function select(list: TeamPhase[], { task, items, phase }: Target): Item[] {
  const names = typeof task === 'string' ? [task] : task ?? items;
  if (names?.length) {
    const missing = new Set(names);
    const found: Item[] = [];
    for (const entry of list) {
      if (phase !== undefined && entry.phase !== phase) continue;
      for (const item of entry.items) {
        if (!missing.delete(item.task)) continue;
        found.push(item);
        if (!missing.size) return found;
      }
    }
    throw new Error(`找不到 TODO 任务：${missing.values().next().value}。请使用任务的完整原文。`);
  }
  const entry = list.find(candidate => candidate.phase === phase);
  if (!entry?.items.length) throw new Error('请指定 task、items 或非空的 TODO 阶段 phase。');
  return entry.items;
}

function advance(list: TeamPhase[]) {
  let next: Item | undefined;
  for (const phase of list) {
    for (const item of phase.items) {
      if (item.status === 'in_progress') return;
      if (!next && item.status === 'pending') next = item;
    }
  }
  if (next) next.status = 'in_progress';
}

export function registerTeamTodo(pi: ExtensionAPI, open: (cwd: string) => Store): void {
  const z = pi.zod;
  const parameters = z.object({
    op: z.enum(['init', 'start', 'done', 'append', 'rm', 'drop', 'block', 'view']),
    list: z.array(z.object({ phase: z.string(), items: z.array(z.string()) }).strict()).nullable().optional(),
    items: z.array(z.string()).nullable().optional(), task: z.union([z.string(), z.array(z.string())]).nullable().optional(),
    phase: z.string().nullable().optional(), reason: z.string().nullable().optional(),
    member: z.string().nullable().optional(), group: z.string().nullable().optional(), ticket: z.string().nullable().optional(),
  }).strict();
  pi.registerTool<typeof parameters>({
    name: 'team_todo', label: '团队待办', loadMode: 'essential', approval: 'write',
    description: prompt('tools/team_todo'), parameters,
    async execute(_call, input, _signal, _update, ctx) {
      // Strict function-calling providers may require every key, including unused filters.
      const p = {
        op: input.op, list: input.list ?? undefined, items: input.items ?? undefined,
        task: input.task?.length ? input.task : undefined, phase: input.phase || undefined,
        reason: input.reason || undefined, member: input.member || undefined,
        group: input.group || undefined, ticket: input.ticket || undefined,
      };
      const { id: member, kind } = ctx.agent;
      if (kind !== 'sub') throw new Error('仅项目协调者和受派成员可使用团队 TODO。');
      const store = open(ctx.cwd);
      const { op, group, ticket } = p;
      if (op === 'view') {
        const board = store.view();
        const coordinator = board.coordinator;
        if (board.closed || (!(coordinator?.member === member && coordinator.state === 'running') && !active(board, member))) {
          throw new Error('成员未获当前项目授权，不能查看团队 TODO。');
        }
        const plans = board.todos ?? [];
        const details = { plans: p.member === undefined && group === undefined && ticket === undefined ? plans :
          plans.filter(plan => (p.member === undefined || plan.member === p.member) &&
            (group === undefined || plan.group === group) && (ticket === undefined || plan.ticket === ticket)) };
        return { content: [{ type: 'text' as const, text: JSON.stringify(details) }], details };
      }
      if (p.member !== undefined || group !== undefined || ticket !== undefined) {
        throw new Error('member、group 和 ticket 仅用于查看；成员只能修改自己的 TODO。');
      }
      const plan = store.updateTodo(member, plan => {
        const list = plan.list;
        if (op === 'init') {
          if (list.some(phase => phase.items.length)) throw new Error('已有团队 TODO，请使用 append、rm 或 drop 调整计划。');
          if (p.list?.length && p.items?.length) throw new Error('init 只能提供 list 或 items 之一。');
          const phases = p.list?.length ? p.list : [{ phase: p.phase ?? defaultPhase, items: p.items }];
          const phaseNames = new Set<string>();
          const tasks = new Set<string>();
          plan.list = phases.map(({ phase, items }) => {
            required(phase, '阶段名称');
            if (phaseNames.has(phase)) throw new Error(`TODO 阶段名称重复：${phase}。`);
            phaseNames.add(phase);
            return { phase, items: pending(items, tasks) };
          });
        } else if (op === 'append') {
          const phase = p.phase === undefined
            ? (list.find(entry => entry.items.some(item => item.status === 'in_progress')) ??
              list.find(entry => entry.items.some(item => item.status === 'pending')) ?? list.at(-1))?.phase ?? defaultPhase
            : required(p.phase, '阶段名称');
          const seen = new Set<string>();
          for (const entry of list) for (const item of entry.items) seen.add(item.task);
          const items = pending(p.items, seen);
          const entry = list.find(candidate => candidate.phase === phase);
          if (entry) for (const item of items) entry.items.push(item);
          else list.push({ phase, items });
        } else if (op === 'start') {
          const [item, extra] = select(list, { task: p.task });
          if (extra) throw new Error('start 只能开始一项 TODO。');
          if (isClosed(item)) throw new Error(`已结束的 TODO 不能重新开始：${item.task}。`);
          for (const entry of list) {
            for (const other of entry.items) if (other.status === 'in_progress') other.status = 'pending';
          }
          item.status = 'in_progress';
          delete item.reason;
        } else {
          const items = select(list, p);
          if (op === 'rm') {
            if (items.some(item => isClosed(item) || item.status === 'blocked')) {
              throw new Error('不能移除已结束或阻塞的 TODO；不再需要的未完成任务请用 drop。');
            }
            const removed = new Set(items);
            for (const entry of list) {
              for (let i = entry.items.length - 1; i >= 0; i--) {
                if (removed.has(entry.items[i])) entry.items.splice(i, 1);
              }
            }
          } else {
            const reason = op === 'block' ? required(p.reason, '阻塞原因') : p.reason;
            const status = op === 'done' ? 'completed' : op === 'drop' ? 'abandoned' : 'blocked';
            for (const item of items) {
              if ((isClosed(item) && item.status !== status) || (op === 'done' && item.status === 'blocked')) {
                throw new Error(`不能修改 TODO 当前状态：${item.task}。阻塞任务应先用 start 恢复。`);
              }
              item.status = status;
              if (reason?.trim() && op !== 'done') item.reason = reason;
            }
          }
        }
        advance(plan.list);
      });
      return { content: [{ type: 'text' as const, text: JSON.stringify(plan) }], details: plan };
    },
  });
}
