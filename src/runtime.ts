import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import type { Board, Store } from './model.ts';
import { registerDispatch, registerLaunch, type Catalog, type Open } from './dispatch.ts';
import { active, assigned, catalog, checkWorkerPath, coordinator, management, reservedTools, workerTool } from './policy.ts';
import { watchProgress } from './progress.ts';
import { prompt } from './prompts.ts';
import { registerWorkspace } from './workspace.ts';

function owns(board: Board, ctx: ExtensionContext) {
  const c = board.coordinator;
  return !!c && c.parent === ctx.agent.id && c.session === ctx.sessionManager.getSessionId();
}

// Worker results and user messages already wake OMP. Only changes made out of band
// (a resume or a specialist blocked before handoff) need a coordinator-side wake.
function watchDecisions(pi: ExtensionAPI, store: Store, ctx: ExtensionContext, initial: Board) {
  let revision = store.revision();
  let paused = initial.paused;
  const blockers = (board: Board) => board.todos?.flatMap(plan => active(board, plan.member)
    ? plan.list.flatMap(l => l.items.filter(i => i.status === 'blocked').map(i => [plan.member, i.task, i.reason])) : []);
  let previous = JSON.stringify(blockers(initial));
  const timer = setInterval(() => {
    const next = store.revision();
    if (next === revision) return;
    revision = next;
    const board = store.view();
    if (!coordinator(board, ctx)) return clearInterval(timer);
    const blocked = blockers(board);
    const key = JSON.stringify(blocked);
    const wake = !board.paused && (paused || (key !== previous && !!blocked?.length));
    previous = key;
    paused = board.paused;
    if (wake) pi.sendMessage({ customType: 'conductor:decision', content: prompt('coordinator/wake'), display: false },
      { triggerTurn: true, deliverAs: 'aside' });
  }, 1000);
  timer.unref();
  return () => clearInterval(timer);
}

export function registerRuntime(pi: ExtensionAPI, open: Open) {
  let roles: Catalog | undefined;
  let routed = false;
  let stop: (() => void) | undefined;
  const watch = (ctx: ExtensionContext) => {
    stop?.();
    stop = undefined;
    if (ctx.agent.kind !== 'main') return;
    const store = open(ctx.cwd);
    const board = store.view();
    if (!owns(board, ctx) || board.closed || board.coordinator!.state === 'stopped') return;
    stop = watchProgress(store, board.coordinator!.member, report => {
      pi.sendMessage({ customType: 'conductor:progress', content: report.text, display: true }, { triggerTurn: false });
    });
  };
  pi.on('session_shutdown', () => { stop?.(); stop = undefined; });
  pi.on('session_switch', (_, ctx) => watch(ctx));
  pi.on('session_start', async (_, ctx) => {
    const store = open(ctx.cwd);
    const board = store.view();
    const c = board.coordinator;
    const a = ctx.agent;
    const enabled = pi.getActiveTools();
    if (a.kind === 'main') {
      if (!roles) {
        roles = catalog(pi.getAllTools().find(t => t.name === 'task')?.description ?? '');
        registerLaunch(pi, open, watch);
      }
      const tools = enabled.filter(name => !reservedTools.includes(name));
      await pi.setActiveTools([...new Set([...tools, 'task', 'board', 'todo'])]);
      const layer = board.goal && !board.closed ? board.layer : process.env.OMP_CONDUCTOR_LAYERFS;
      ctx.ui.setStatus('conductor', `Conductor${layer ? ' · LayerFS' : ''} · /board · /team`);
      watch(ctx);
      return;
    }
    if (c && !board.closed && c.state !== 'stopped' && a.depth === 1 && a.id === c.member && a.name === 'task' && a.parentId === c.parent) {
      store.connectCoordinator(a.id, ctx.sessionManager.getSessionId());
      if (!roles) {
        roles = catalog(pi.getAllTools().find(t => t.name === 'task')?.description ?? '');
        registerDispatch(pi, open);
      }
      await pi.setActiveTools(management);
      stop?.();
      stop = watchDecisions(pi, store, ctx, store.view());
      return;
    }
    const t = assigned(board, ctx);
    if (t && board.layer && !routed) {
      registerWorkspace(pi, open);
      routed = true;
    }
    const tools = enabled.filter(name => workerTool(name, t, !!board.layer));
    if (t) tools.push('team_todo', 'handoff', 'write');
    await pi.setActiveTools([...new Set(tools)]);
  });
  pi.on('before_subagent_spawn', (e, ctx) => {
    if (e.invocationKind === 'task' && e.spawnKey) {
      const board = open(ctx.cwd).view();
      const c = board.coordinator;
      if (ctx.agent.kind === 'main' && owns(board, ctx) && c?.state === 'starting' &&
          e.spawnKey === c.member && e.agent === 'task') return;
      if (!board.paused && coordinator(board, ctx)) {
        const a = active(board, e.spawnKey)?.active;
        if (a?.session === c!.childSession && a?.role === e.agent && (!board.layer || a.revision)) return;
      }
    }
    return { block: true, reason: '没有匹配的项目、会话和岗位授权。' };
  });
  pi.on('tool_call', (e, ctx) => {
    const name = e.toolName;
    const input = e.input as Record<string, unknown>;
    if (ctx.agent.kind === 'main') {
      if (reservedTools.includes(name) || (name === 'task' && ('tasks' in input || 'task' in input || 'ids' in input))) {
        return { block: true, reason: '请通过 task 启动协调者，不直接管理工单。' };
      }
      if (name === 'write' && String(input.path).startsWith('agent://')) {
        const board = open(ctx.cwd).view();
        const c = board.coordinator;
        if (!c || !owns(board, ctx) || c.state === 'stopped' || input.path !== `agent://${c.member}`) {
          return { block: true, reason: '请向当前主会话所属项目的协调者发送意见。' };
        }
      }
      return;
    }
    const board = open(ctx.cwd).view();
    if (coordinator(board, ctx)) {
      if (!management.includes(name) || (name === 'task' && (!Array.isArray(input.ids) || 'tasks' in input || 'task' in input)) ||
          (name === 'write' && (typeof input.member !== 'string' || 'path' in input))) {
        return { block: true, reason: '协调者不能直接执行生产操作或绕过工单。' };
      }
      return;
    }
    const t = assigned(board, ctx);
    if (!workerTool(name, t, !!board.layer) || (board.layer && !routed)) {
      return { block: true, reason: '成员未获授权、工具未隔离或已经交件。' };
    }
    if (t && !['team_todo', 'yield', 'handoff'].includes(name) &&
        !board.todos?.some(p => p.member === ctx.agent.id && p.list.some(l => l.items.length))) {
      return { block: true, reason: '开始工作前请先用 team_todo 建立个人计划。' };
    }
    if (t && (name === 'write' || name === 'edit') && (!board.layer || String(input.path).startsWith('agent://'))) {
      const paths = Array.isArray(input.paths) && input.paths.length ? input.paths : [input.path];
      try {
        for (const path of paths) checkWorkerPath(board, t, ctx.cwd, String(path ?? ''), ctx.agent.parentId);
      } catch (error) { return { block: true, reason: String(error) }; }
    }
  });
  pi.on('tool_result', (e, ctx) => {
    if (e.toolName !== 'write' || e.isError) return;
    const { path, content } = e.input as Record<string, unknown>;
    if (typeof path !== 'string' || !path.startsWith('agent://') || typeof content !== 'string') return;
    const store = open(ctx.cwd);
    const state = store.view();
    if (!state.coordinator || state.closed) return;
    const to = path.slice(8).replace(/\?progress$/, '');
    if (ctx.agent.kind === 'main' ? !owns(state, ctx) || state.coordinator.member !== to : !assigned(state, ctx)) return;
    store.message({ from: ctx.agent.id, to, text: content, at: Date.now(), kind: ctx.agent.kind === 'main' ? 'feedback' : 'peer' });
  });
  return () => roles;
}
