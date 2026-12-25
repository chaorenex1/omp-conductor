import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';
import { registerConsole } from './console.ts';
import { current, response } from './dispatch.ts';
import type { Store } from './model.ts';
import { publishNative } from './native-git.ts';
import { deliverNative, projectRoot } from './native.ts';
import { assigned } from './policy.ts';
import { prompt } from './prompts.ts';
import { registerRuntime } from './runtime.ts';
import { openStore } from './store.ts';
import { assertPlanComplete, registerTeamTodo } from './team-todo.ts';

export default function conductor(pi: ExtensionAPI) {
  const handles = new Map<string, Store>();
  const open = (cwd: string) => {
    const root = projectRoot(cwd);
    let store = handles.get(root);
    if (!store) { store = openStore(root); handles.set(root, store); }
    return store;
  };
  const getRoles = registerRuntime(pi, open);
  registerTeamTodo(pi, open);
  pi.on('session_shutdown', () => {
    for (const db of handles.values()) db.close();
    handles.clear();
  });

  const z = pi.zod;
  pi.registerTool({
    name: 'board', label: '团队与工单', loadMode: 'essential', approval: 'read',
    description: prompt('tools/board'),
    parameters: z.object({ id: z.string().optional() }),
    async execute(_call, { id }, _signal, _update, ctx) {
      const state = (ctx.agent.kind === 'main' ? open(ctx.cwd) : current(ctx, open)).view();
      // The full reports are available in /team. Replaying every past snapshot
      // on each coordination turn would grow model input quadratically.
      return response({ ...state, reports: state.reports?.slice(-1), roles: getRoles(),
        tickets: id ? state.tickets.filter(t => t.id === id) : state.tickets });
    },
  });
  const project = z.object({ action: z.enum(['decide', 'finish']), text: z.string().optional(),
    feedbackIds: z.array(z.number().int().positive()).nullable().optional() });
  pi.registerTool<typeof project>({
    name: 'project', label: '项目管理', loadMode: 'essential', approval: 'write',
    description: prompt('tools/project'),
    parameters: project,
    async execute(_call, p, _signal, _update, ctx) {
      const store = current(ctx, open);
      if (p.action === 'decide') store.decide(p.text ?? '', p.feedbackIds ?? undefined);
      else {
        const board = store.view();
        if (board.native) {
          store.beginPublish();
          store.finish(await publishNative(store.view().native!));
        } else {
          assertPlanComplete(board, ctx.agent.id);
          store.finish();
        }
      }
      const { goal, native, closed } = store.view();
      return response({ action: p.action, goal, native, closed });
    },
  });
  const group = z.object({
    action: z.enum(['create', 'discard']), name: z.string(), from: z.string().nullable().optional(),
    at: z.string().nullable().optional(), reason: z.string().nullable().optional(),
  });
  pi.registerTool<typeof group>({
    name: 'group', label: '管理协作分支', loadMode: 'essential', approval: 'write', parameters: group,
    description: prompt('tools/group'),
    async execute(_call, p, _signal, _update, ctx) {
      const store = current(ctx, open);
      if (p.action === 'create') store.group(p.name, p.from || undefined, p.at || undefined);
      else store.discard(p.name, p.reason ?? '');
      return response(store.view().native!.groups!.find(g => g.name === p.name));
    },
  });
  const summary = z.string().regex(/^[A-Z][A-Za-z0-9]{0,23}$/);
  const spec = z.object({
    title: z.string(), brief: z.string(), role: z.string(), reviewer: z.string(), group: z.string().optional(),
    taskSummary: summary, reviewSummary: summary,
    access: z.enum(['inspect', 'produce']), criteria: z.array(z.string()),
    resources: z.array(z.string()), depends: z.array(z.string()),
  });
  const ticket = z.object({ action: z.enum(['create', 'revise', 'unblock', 'cancel']), id: z.string().optional(),
    spec: spec.optional(), reason: z.string().optional() });
  pi.registerTool<typeof ticket>({
    name: 'ticket', label: '管理工单', loadMode: 'essential', approval: 'write',
    description: prompt('tools/ticket'),
    parameters: ticket,
    async execute(_call, p, _signal, _update, ctx) {
      const store = current(ctx, open);
      let id = p.id ?? '';
      if (p.action === 'create' || p.action === 'revise') {
        if (!p.spec) throw new Error('缺少工单内容 spec。');
        const roles = getRoles();
        for (const name of [p.spec.role, p.spec.reviewer]) {
          if (!roles || !Object.hasOwn(roles, name)) throw new Error(`未知岗位 ${name}，请先查 board。`);
        }
        if (p.action === 'create') id = store.create(p.spec);
        else store.revise(id, p.spec);
      } else if (p.action === 'unblock') store.unblock(id, p.reason ?? '');
      else store.cancel(id, p.reason ?? '');
      return response({ id, status: store.view().tickets.find(t => t.id === id)?.status });
    },
  });
  const handoff = z.object({ outcome: z.enum(['submit', 'pass', 'reject', 'blocked']), summary: z.string(), evidence: z.array(z.string()) });
  pi.registerTool<typeof handoff>({
    name: 'handoff', label: '提交工单证据', loadMode: 'essential', approval: 'write',
    description: prompt('tools/handoff'),
    parameters: handoff,
    async execute(_call, report, _signal, _update, ctx) {
      const store = open(ctx.cwd);
      const state = store.view();
      if (!assigned(state, ctx)) throw new Error('当前会话未获交件授权。');
      if (ctx.getAsyncJobSnapshot()?.running.length) throw new Error('仍有后台作业运行。请先结束并核实作业再交件。');
      if (!state.native && report.outcome !== 'blocked') assertPlanComplete(state, ctx.agent.id);
      const revision = state.native ? await deliverNative(store, ctx, report) : store.report(ctx.agent.id, report);
      return response({ member: ctx.agent.id, outcome: report.outcome, revision });
    },
  });
  registerConsole(pi, open);
}
