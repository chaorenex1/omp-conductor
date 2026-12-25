import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import type { Board, Store } from './model.ts';
import { active, batch, coordinator, peer } from './policy.ts';
import { coordinatorPrompt, prompt } from './prompts.ts';
import { feedbackFor } from './store.ts';
import { groupOf } from './groups.ts';
import { groupSession, prepareNative, projectRoot } from './native.ts';
import { initializeNative } from './native-git.ts';
import { nativeBackend, nativeMode } from './isolation.ts';

export type Open = (cwd: string) => Store;
export type Catalog = Record<string, string>;

export function current(ctx: ExtensionContext, open: Open) {
  const store = open(ctx.cwd);
  const board = store.view();
  if (!coordinator(board, ctx)) throw new Error('仅当前项目的协调者可以管理项目。');
  const jobs = ctx.getAsyncJobSnapshot();
  // Absence from the queue does not prove that the member has stopped.
  if (jobs?.recent.length) {
    const session = ctx.sessionManager.getSessionId();
    const stopped = new Set(jobs.recent.filter(j => j.type === 'task' &&
      (j.status === 'completed' || j.status === 'failed')).map(j => j.agentId ?? j.id));
    for (const t of board.tickets) {
      const a = t.active;
      if (!a || a.session !== session) continue;
      const job = board.native ? groupOf(board, a.group).lease!.member : a.member;
      if (!stopped.has(job) || jobs.running.some(j => (j.agentId ?? j.id) === job)) continue;
      store.interrupt(a.member, 'omp 已结束该成员，但未收到有效 handoff，请核实产物后解阻。');
    }
  }
  return store;
}

export function response(data: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data) }], details: data };
}

interface NativeDetails {
  results?: { id: string }[];
  progress?: { id: string; status: string }[];
  async?: unknown;
}

function checkTarget(board: Board) {
  if (!!board.native !== nativeMode()) {
    throw new Error(`已有项目与当前隔离模式不符，请在 OMP 全局设置中${board.native ? '开启' : '关闭'} task.isolation.enabled 后重新启动并恢复。`);
  }
}

export function registerLaunch(pi: ExtensionAPI, open: Open, watch: (ctx: ExtensionContext) => void) {
  const z = pi.zod;
  const parameters = z.object({ goal: z.string().nullable().optional(), resume: z.boolean().nullable().optional() }).strict();
  pi.registerTool<typeof parameters>({
    name: 'task', label: '启动团队协调者', loadMode: 'essential', approval: 'exec', parameters,
    description: prompt('tools/launch'),
    async execute(_call, { goal, resume }, signal, onUpdate, ctx) {
      if (ctx.agent.kind !== 'main' || !ctx.invokeTool) throw new Error('主会话需要原生 task 才能启动团队。');
      if (resume ? !!goal?.trim() : !goal?.trim()) throw new Error('请指定新项目 goal，或仅传 resume:true 恢复项目。');
      const store = open(ctx.cwd);
      const before = store.view();
      if (resume) {
        if (!before.goal || before.closed) throw new Error('没有可恢复的项目。');
        checkTarget(before);
      } else {
        if (before.goal && !before.closed) throw new Error('已有未归档项目。查看 board，联系现有协调者或恢复已停止的项目。');
        if (nativeMode()) {
          const native = await initializeNative(projectRoot(ctx.cwd));
          const seed = process.env.OMP_CONDUCTOR_SEED === '1';
          native.isolation = {
            configuredBackend: nativeBackend, parent: seed ? 'seed' : 'project',
            seedReason: seed ? '原目录没有可用的 Git 基线，使用独立空仓承载隔离任务。' : undefined,
          };
          signal?.throwIfAborted();
          store.start(goal!, native);
        } else {
          signal?.throwIfAborted();
          store.start(goal!);
        }
      }
      const c = store.claimCoordinator(ctx.sessionManager.getSessionId(), ctx.agent.id);
      watch(ctx);
      const result = await ctx.invokeTool<NativeDetails>({
        context: JSON.stringify({ goal: store.view().goal, resume: !!resume, member: c.member, parent: c.parent }),
        tasks: [{ name: c.member, agent: 'task', isolated: false, task: coordinatorPrompt(!!store.view().native), solutionSpace: prompt('templates/coordinate') }],
      }, { signal, onUpdate });
      const d = result.details;
      // Unknown transport outcomes leave the lease intact until positively reconciled.
      if (!d?.async && d?.results?.length === 0) store.stopCoordinator(c.member, '原生 task 未能启动协调者。');
      return result;
    },
  });
}

export function registerGroupDispatch(pi: ExtensionAPI, open: Open) {
  const parameters = pi.zod.object({}).strict();
  pi.registerTool<typeof parameters>({
    name: 'task', label: '执行组内派工', loadMode: 'essential', approval: 'exec',
    description: prompt('tools/native-dispatch'), parameters,
    async execute(_call, _input, signal, onUpdate, ctx) {
      const store = open(ctx.cwd);
      if (!ctx.invokeTool || !groupSession(store.view(), ctx)) throw new Error('无组级派工权限。');
      signal?.throwIfAborted();
      const assignments = store.startBatch(ctx.agent.id, ctx.sessionManager.getSessionId());
      const result = await ctx.invokeTool<NativeDetails>(batch(store.view(), assignments), { signal, onUpdate });
      if (!result.details?.async && result.details?.results?.length === 0) {
        for (const a of assignments) if (active(store.view(), a.member)) store.interrupt(a.member, '原生任务预检未通过。');
      }
      return result;
    },
  });
}

function groupBatch(board: Board, names: string[]) {
  return {
    context: JSON.stringify({ goal: board.goal, coordinator: board.coordinator!.member }),
    tasks: [...new Set(names)].map(name => {
      const group = groupOf(board, name);
      const lease = group.lease!;
      return { agent: 'task', name: lease.member.slice(lease.member.lastIndexOf('.') + 1), isolated: true,
        task: `${prompt('templates/native-group')}\n${JSON.stringify({ group: name, phase: lease.phase })}`,
        solutionSpace: prompt('tools/native-dispatch') };
    }),
  };
}

export function registerDispatch(pi: ExtensionAPI, open: Open) {
  const z = pi.zod;
  const dispatch = z.object({ ids: z.array(z.string()) });
  pi.registerTool<typeof dispatch>({
    name: 'task', label: '派发工单', loadMode: 'essential', approval: 'exec',
    description: prompt('tools/dispatch'), parameters: dispatch,
    async execute(_call, { ids }, signal, onUpdate, ctx) {
      if (!ctx.invokeTool) throw new Error('缺少原生 task，不能派工。');
      const store = current(ctx, open);
      const board = store.view();
      checkTarget(board);
      if (!board.native && !board.todos?.some(p => p.member === ctx.agent.id && p.list.some(l => l.items.length))) {
        throw new Error('请先用 team_todo 建立协调计划。');
      }
      const assigned = store.reserve(ids, ctx.sessionManager.getSessionId());
      if (board.native) await prepareNative(store, assigned);
      const state = store.view();
      if (state.paused || signal?.aborted) {
        for (const a of assigned) store.interrupt(a.member, '准备期间暂停或取消了派工。');
        throw new Error('派工已停止，未启动成员。');
      }
      const jobs = state.native ? groupBatch(state, assigned.map(a => a.group!)) : batch(state, assigned);
      const result = await ctx.invokeTool<NativeDetails>(jobs, { signal, onUpdate });
      const details = result.details;
      const refused = !details?.async && details?.results?.length === 0;
      for (const a of assigned) {
        const job = state.native ? groupOf(state, a.group).lease!.member : a.member;
        const failed = details?.progress?.some(r => r.id === job && r.status === 'failed');
        if (!refused && !failed && !details?.results?.some(r => r.id === job)) continue;
        if (active(store.view(), a.member)) store.interrupt(a.member, refused || failed ? '派工预检未通过' : '成员已返回但没有交件');
      }
      return result;
    },
  });
  const contact = z.object({ member: z.string(), message: z.string(), kind: z.enum(['progress', 'question']).optional(),
    feedbackIds: z.array(z.number().int().positive()).nullable().optional() });
  pi.registerTool<typeof contact>({
    name: 'write', label: '联系团队', loadMode: 'essential', approval: 'write',
    description: prompt('tools/contact'), parameters: contact,
    async execute(_call, { member, message, kind, feedbackIds }, signal, _update, ctx) {
      if (!ctx.invokeTool || !message.trim()) throw new Error('消息为空或原生通信不可用。');
      const store = current(ctx, open);
      const state = store.view();
      const parent = state.coordinator!.parent;
      const main = member === 'Main' || member === parent;
      const mode = main ? kind ?? 'progress' : 'peer';
      if (feedbackIds?.length) {
        if (mode !== 'progress' || new Set(feedbackIds).size !== feedbackIds.length) {
          throw new Error('只有发往 Main 的 progress 可以关联用户意见，编号不能重复。');
        }
        for (const id of feedbackIds) feedbackFor(state, id, 'progress');
      }
      const path = main ? `agent://${parent}${mode === 'progress' ? '?progress' : ''}`
        : peer(state, ctx.sessionManager.getSessionId(), member);
      const result = await ctx.invokeTool({ path, content: message }, { signal });
      if (!result.isError) store.message({ kind: mode, from: ctx.agent.id, to: main ? parent : member, text: message, at: Date.now() }, feedbackIds ?? undefined);
      return result;
    },
  });
}
