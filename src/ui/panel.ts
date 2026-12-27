import type { ExtensionAPI, ExtensionCommandContext } from '@oh-my-pi/pi-coding-agent';
import { isDeepStrictEqual } from 'node:util';
import { isMainThread } from 'node:worker_threads';
import type { Board } from '../planning/model.ts';
import { executions } from '../planning/plan.ts';
import type { OmpTaskActivity } from '../supervision/reports.ts';
import { createPanelRenderer } from './renderer.ts';
import { prompt } from '../resources/prompts.ts';
import { createSharedPanelData, sharedPanelTabs } from './panel-data.ts';
import type { WorkspaceStore } from '../storage/workspace-store.ts';

export function sharedPanelSource(store: Pick<WorkspaceStore, 'view' | 'read' | 'baseline'>,
  observeTasks?: (board: Board) => readonly OmpTaskActivity[] | undefined,
) {
  let hasGoal = false;
  let lastStamp: string | undefined;
  let lastTasks: readonly OmpTaskActivity[] | undefined;
  let baselineId: string | undefined;
  let startingCommit: string | undefined;
  return {
    tabs: sharedPanelTabs,
    drillDown: true,
    sample() {
      if (!hasGoal) {
        const board = store.view();
        hasGoal = !!board.workspace;
        if (!hasGoal) {
          if (lastStamp === '') return;
          lastStamp = '';
          return { data: createSharedPanelData(board), goal: board.goal, members: [], state: { text: 'No shared goal', tone: 'muted' as const } };
        }
      }
      return store.read((board, db) => {
        const ws = board.workspace!;
        // data_version excludes writes made on this connection, including plan-only changes.
        const { data_version, local_changes } = db.query<{ data_version: number; local_changes: number }, []>(
          'SELECT data_version, total_changes() AS local_changes FROM pragma_data_version').get()!;
        const stamp = `${ws.goalId}:${ws.runEpoch}:${data_version}:${local_changes}`;
        const tasks = !board.closed ? observeTasks?.(board) : undefined;
        if (stamp === lastStamp && isDeepStrictEqual(lastTasks, tasks)) return;
        if (ws.baselineId !== baselineId) {
          baselineId = ws.baselineId;
          startingCommit = undefined;
          if (baselineId) {
            try { startingCommit = store.baseline().head; }
            catch { /* The Git starting point is unavailable. */ }
          }
        }
        const data = createSharedPanelData(board, db, startingCommit, tasks);
        lastStamp = stamp;
        lastTasks = tasks;
        const members = !board.closed && ws.coordinator
          ? [...new Set([...(ws.coordinatorMember ? [ws.coordinatorMember] : []), ...executions(board).flatMap(({ active }) =>
            active?.sid && active.runEpoch === ws.runEpoch ? [active.member] : [])])]
          : [];
        const paused = board.paused || board.control?.mode && board.control.mode !== 'running';
        const text = board.closed ? 'Archived' : paused ? board.control?.mode ?? 'Paused' : ws.coordinator ? 'Coordinator registered' : 'Waiting for coordinator';
        return { data, members, goal: board.goalPlan?.text ?? board.goal, state: { text, tone: paused ? 'warning' as const : 'muted' as const } };
      });
    },
  };
}

/** Registered by Main only. A routed worker or a non-interactive session must never mount UI. */
export function registerSharedPanel(
  pi: Pick<ExtensionAPI, 'registerCommand'>,
  getStore: () => WorkspaceStore,
  observeTasks?: (ctx: ExtensionCommandContext, board: Board) => readonly OmpTaskActivity[] | undefined,
): void {
  pi.registerCommand('team', {
    description: prompt('commands/team'),
    async handler(args, ctx) {
      if (!isMainThread || ctx.agent.kind !== 'main' || ctx.agent.depth !== 0 || ctx.mode !== 'tui' || !ctx.hasUI) return;
      if (args.trim()) { ctx.ui.notify('Usage: /team', 'warning'); return; }
      try {
        const source = sharedPanelSource(getStore(), observeTasks && (board => observeTasks(ctx, board)));
        await ctx.ui.custom<void>((ui, theme, _keybindings, done) =>
          createPanelRenderer(source, ui, theme, () => done(), () => ctx.getAsyncJobSnapshot()), { overlay: true, fullscreen: true });
      } catch {
        ctx.ui.notify('Could not inspect the shared workspace. No outcome was verified.', 'warning');
      }
    },
  });
}
