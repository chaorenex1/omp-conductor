import type { ExtensionAPI, ExtensionCommandContext } from '@oh-my-pi/pi-coding-agent';
import { isDeepStrictEqual } from 'node:util';
import { isMainThread } from 'node:worker_threads';
import { preparationOwnerState } from '../host/preparations.ts';
import type { Board, Report } from '../planning/model.ts';
import { executions } from '../planning/plan.ts';
import type { OmpTaskActivity } from '../supervision/reports.ts';
import { createPanelRenderer } from './renderer.ts';
import { prompt } from '../resources/prompts.ts';
import { readExecutionReport } from '../storage/execution-reports.ts';
import { mainStartup } from '../tools/recovery.ts';
import { createSharedPanelData, readPanelInputs, sharedPanelTabs, type PanelInputs } from './panel-data.ts';
import type { WorkspaceStore } from '../storage/workspace-store.ts';
import type { PanelPage } from './types.ts';

interface PanelViewAuthority {
  mainSid: string;
  reportIssueAvailable?: boolean;
  mainStarting?(): boolean;
}

export function sharedPanelSource(store: Pick<WorkspaceStore, 'readRecovery' | 'baselineReport'>,
  observeTasks?: (board: Board) => readonly OmpTaskActivity[] | undefined, authority?: PanelViewAuthority,
) {
  let lastBoard: Board | undefined;
  let lastStamp: string | undefined;
  let lastTasks: readonly OmpTaskActivity[] | undefined;
  let baselineId: string | undefined;
  let startingCommit: string | undefined;
  let inputHistory: PanelInputs | undefined;
  let inputGoal: string | undefined;
  let lastRead: { key: string; report: Report | undefined } | undefined;
  function readReport(goalId: string, runEpoch: number, executionId: string, attemptId: string, digest: string, batchId?: string) {
    const key = JSON.stringify([goalId, runEpoch, executionId, attemptId, digest, batchId]);
    if (lastRead?.key === key) return lastRead.report;
    let report: Report | undefined;
    try {
      report = store.readRecovery((board, db) => {
        if (authority && board.hostMainSid !== authority.mainSid || board.workspace?.goalId !== goalId || board.workspace.runEpoch !== runEpoch) return;
        const attempt = executions(board).find(execution => execution.id === executionId)?.history
          .find(item => item.attemptId === attemptId && item.batchId === batchId && item.report?.detail?.digest === digest);
        return attempt && readExecutionReport(db, board, executionId, attempt);
      });
    } catch { /* The panel may still be showing a snapshot after its store was retired. */ }
    lastRead = { key, report };
    return report;
  }
  function unbound(board?: Board) {
    const startup = mainStartup(board, authority?.mainStarting?.());
    const stamp = JSON.stringify(startup);
    if (lastStamp === stamp) return;
    lastStamp = stamp;
    lastBoard = lastRead = lastTasks = inputHistory = inputGoal = baselineId = startingCommit = undefined;
    const guidance = { key: 'main-unbound', title: 'Main 尚未绑定', subtitle: startup.nextStep, detail: () => [startup.nextStep] };
    return { data: (tab: number): PanelPage => ({ rows: tab === 0 ? [guidance] : [], empty: 'Main 尚未绑定，暂无可查看的团队记录。' }),
      goal: '', members: [], state: { text: '等待绑定', tone: 'muted' as const } };
  }
  return {
    tabs: sharedPanelTabs,
    drillDown: true,
    sample(nativeOnly = false) {
      if (nativeOnly && (!lastBoard || isDeepStrictEqual(lastTasks, observeTasks?.(lastBoard)))) return;
      let hasGoal = false;
      const snapshot = store.readRecovery((board, db, format) => {
        hasGoal = true;
        if (authority && board.hostMainSid !== authority.mainSid) return unbound(board);
        const ws = board.workspace!;
        // data_version excludes writes made on this connection, including plan-only changes.
        const { data_version, local_changes } = db.query<{ data_version: number; local_changes: number }, []>(
          'SELECT data_version, total_changes() AS local_changes FROM pragma_data_version').get()!;
        const owner = preparationOwnerState(board);
        const stamp = `${ws.goalId}:${ws.runEpoch}:${data_version}:${local_changes}:${owner}`;
        const coordinatorActive = !board.closed && owner === 'active';
        const tasks = coordinatorActive ? observeTasks?.(board) : undefined;
        if (stamp === lastStamp && isDeepStrictEqual(lastTasks, tasks)) return;
        lastBoard = coordinatorActive ? board : undefined;
        if (inputGoal !== ws.goalId || ws.baselineId !== baselineId) {
          baselineId = ws.baselineId;
          startingCommit = undefined;
          if (baselineId) {
            try { startingCommit = store.baselineReport().head; }
            catch { /* The Git starting point is unavailable. */ }
          }
        }
        const inputs = readPanelInputs(board, db, format, inputGoal === ws.goalId ? inputHistory : undefined);
        const data = createSharedPanelData(board, db, startingCommit, tasks, owner, inputs,
          readReport.bind(undefined, ws.goalId, ws.runEpoch), authority?.reportIssueAvailable);
        inputHistory = inputs;
        inputGoal = ws.goalId;
        lastStamp = stamp;
        lastTasks = tasks;
        const members = coordinatorActive
          ? [...new Set([...(ws.coordinatorMember ? [ws.coordinatorMember] : []), ...executions(board).flatMap(({ active }) =>
            active?.sid && active.runEpoch === ws.runEpoch ? [active.member] : [])])]
          : [];
        const controlMode = board.control?.mode;
        const paused = board.paused || controlMode && controlMode !== 'running';
        const unverified = !board.closed && (owner === 'unknown' || owner === 'stopped');
        const text = board.closed ? '已归档' : unverified ? '协调者状态待核实'
          : paused ? controlMode === 'stopping' ? '正在停止' : controlMode === 'stopped' ? '已停止' : '已暂停'
          : coordinatorActive ? '团队运行中' : '等待协调者';
        const tone = paused || unverified ? 'warning' : coordinatorActive ? 'success' : 'muted';
        return { data, members, goal: board.goalPlan?.text ?? board.goal, revision: board.goalPlan?.revision,
          state: { text, tone } as const };
      });
      return hasGoal ? snapshot : unbound();
    },
  };
}

interface PanelOptions {
  tasks?(ctx: ExtensionCommandContext, board: Board): readonly OmpTaskActivity[] | undefined;
  watchJobs?(refresh: () => void): () => void;
  lifetime?: AbortSignal;
  reportIssueAvailable?(): boolean;
  mainStarting?(): boolean;
}

/** Registered by Main only. A routed worker or a non-interactive session must never mount UI. */
export function registerSharedPanel(
  pi: Pick<ExtensionAPI, 'registerCommand'>,
  getStore: (ctx: ExtensionCommandContext) => WorkspaceStore,
  options: PanelOptions = {},
): void {
  pi.registerCommand('team', {
    description: prompt('commands/team'),
    async handler(args, ctx) {
      if (!isMainThread || ctx.agent.kind !== 'main' || ctx.agent.depth !== 0 || ctx.mode !== 'tui' || !ctx.hasUI) return;
      if (args.trim()) { ctx.ui.notify('Usage: /team', 'warning'); return; }
      try {
        const { tasks, watchJobs, lifetime } = options;
        if (lifetime?.aborted) return;
        const store = getStore(ctx);
        const source = sharedPanelSource(store, tasks && (board => tasks(ctx, board)), {
          mainSid: ctx.sessionManager.getSessionId(), reportIssueAvailable: options.reportIssueAvailable?.() ?? false, mainStarting: options.mainStarting,
        });
        await ctx.ui.custom<void>((ui, _theme, _keybindings, done) =>
          createPanelRenderer(source, ui, () => ctx.ui.theme, () => done(), () => ctx.getAsyncJobSnapshot(), refresh => {
            let stopped = false;
            let queued = false;
            let boardChanged = false;
            const wake = (changed: boolean) => {
              boardChanged ||= changed;
              if (queued || stopped) return;
              queued = true;
              queueMicrotask(() => {
                queued = false;
                if (stopped) return;
                const nativeOnly = !boardChanged;
                boardChanged = false;
                refresh(Date.now(), nativeOnly);
              });
            };
            const stopBoard = store.watchSignals(signal => {
              // A newer goal or epoch can replace the bound panel with the startup view.
              if (signal.type === 'board') wake(true);
            });
            const stopJobs = watchJobs?.(() => wake(false));
            const stop = () => {
              if (stopped) return;
              stopped = true;
              stopBoard();
              stopJobs?.();
            };
            return stop;
          }, lifetime), { overlay: true, fullscreen: true });
      } catch {
        ctx.ui.notify('Could not inspect the shared workspace. No outcome was verified.', 'warning');
      }
    },
  });
}
