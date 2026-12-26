import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';
import { isMainThread } from 'node:worker_threads';
import { createPanelRenderer } from './renderer.ts';
import { prompt } from '../resources/prompts.ts';
import { createSharedPanelData, sharedPanelTabs } from './panel-data.ts';
import type { WorkspaceStore } from '../storage/workspace-store.ts';

export function sharedPanelSource(store: Pick<WorkspaceStore, 'view' | 'read' | 'baseline'>, roles?: Readonly<Record<string, string>>) {
  let hasGoal = false;
  let lastStamp: string | undefined;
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
        // Board revisions alone do not reflect journal-only or inbox-cursor changes.
        const version = db.query<{ data_version: number }, []>('PRAGMA data_version').get()?.data_version;
        const stamp = `${ws.goalId}:${ws.runEpoch}:${ws.goalRev}:${version}`;
        if (stamp === lastStamp) return;
        if (ws.baselineId && !startingCommit) {
          try { startingCommit = store.baseline().head; }
          catch { /* The Git starting point is unverified when its immutable record is unavailable. */ }
        }
        const data = createSharedPanelData(board, db, startingCommit, roles);
        lastStamp = stamp;
        const members = !board.closed && ws.coordinator
          ? [...new Set([...(ws.coordinatorMember ? [ws.coordinatorMember] : []), ...board.tickets.flatMap(({ active }) =>
            active?.runEpoch === ws.runEpoch ? [active.member] : [])])]
          : [];
        const paused = board.paused || board.control?.mode && board.control.mode !== 'running';
        const text = board.closed ? 'Archived' : paused ? board.control?.mode ?? 'Paused' : ws.coordinator ? 'Coordinator registered' : 'Waiting for coordinator';
        return { data, members, goal: board.goal, state: { text, tone: paused ? 'warning' as const : 'muted' as const } };
      });
    },
  };
}

/** Registered by Main only. A routed worker or a non-interactive session must never mount UI. */
export function registerSharedPanel(
  pi: Pick<ExtensionAPI, 'registerCommand'>,
  getStore: () => WorkspaceStore,
  getRoles: () => Readonly<Record<string, string>> | undefined,
): void {
  pi.registerCommand('team', {
    description: prompt('commands/team'),
    async handler(args, ctx) {
      if (!isMainThread || ctx.agent.kind !== 'main' || ctx.agent.depth !== 0 || ctx.mode !== 'tui' || !ctx.hasUI) return;
      if (args.trim()) { ctx.ui.notify('Usage: /team', 'warning'); return; }
      try {
        const source = sharedPanelSource(getStore(), getRoles());
        await ctx.ui.custom<void>((ui, theme, _keybindings, done) =>
          createPanelRenderer(source, ui, theme, () => done(), () => ctx.getAsyncJobSnapshot()), { overlay: true, fullscreen: true });
      } catch {
        ctx.ui.notify('Could not inspect the shared workspace. No outcome was verified.', 'warning');
      }
    },
  });
}
