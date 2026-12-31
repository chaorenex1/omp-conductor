import type { ExtensionAPI, ExtensionCommandContext } from '@oh-my-pi/pi-coding-agent';
import { isDeepStrictEqual } from 'node:util';
import { isMainThread } from 'node:worker_threads';
import { preparationOwnerState } from '../host/preparations.ts';
import type { Board, Report } from '../planning/model.ts';
import { executions } from '../planning/plan.ts';
import type { OmpTaskActivity } from '../supervision/reports.ts';
import { createPanelRenderer } from './renderer.ts';
import { startupGuidance } from './text.ts';
import { prompt } from '../resources/prompts.ts';
import { readExecutionReport } from '../storage/execution-reports.ts';
import { controlLocation } from '../storage/control-db.ts';
import { watchWorkspaceSignals } from '../storage/workspace-signals.ts';
import type { DirectoryTeam } from '../tools/directory.ts';
import { branchConflictScopes } from '../tools/plan-tools.ts';
import { mainStartup } from '../tools/recovery.ts';
import { createProjectPanelData, createSharedPanelData, readPanelInputs, sharedPanelTabs, type PanelInputs } from './panel-data.ts';
import { teamNameOf, type WorkspaceStore } from '../storage/workspace-store.ts';
import { dispatchBoard, namedPanelTarget, panelTarget, panelTeams, type PanelTarget } from './panel-dispatch.ts';
import type { PanelPage } from './types.ts';

interface PanelViewAuthority {
  mainSid: string;
  teamId?: string;
  runEpoch?: number;
  directoryTeam?(board: Board): DirectoryTeam;
  reportIssueAvailable?: boolean;
  mainStarting?(): boolean;
}

export function sharedPanelSource(store: Pick<WorkspaceStore, 'readRecovery' | 'baselineReport'>,
  observeTasks?: (board: Board) => readonly OmpTaskActivity[] | undefined, authority?: PanelViewAuthority,
) {
  let lastBoard: Board | undefined;
  let lastCoordinatorActive = false;
  let lastStamp: string | undefined;
  let lastTasks: readonly OmpTaskActivity[] | undefined;
  let lastDirectory: DirectoryTeam | undefined;
  const directoryTeam = authority?.directoryTeam;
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
        if ((authority && !authority.teamId && board.hostMainSid !== authority.mainSid) ||
            board.workspace?.goalId !== goalId || board.workspace.runEpoch !== runEpoch) return;
        const attempt = executions(board).find(execution => execution.id === executionId)?.history
          .find(item => item.attemptId === attemptId && item.batchId === batchId && item.report?.detail?.digest === digest);
        return attempt && readExecutionReport(db, board, executionId, attempt);
      });
    } catch { /* The panel may still be showing a snapshot after its store was retired. */ }
    lastRead = { key, report };
    return report;
  }
  function unbound(board?: Board) {
    const nextStep = authority?.teamId ? '工作区不再可用，按 T 切换团队或运行 /workspace。'
      : startupGuidance(mainStartup(board, authority?.mainStarting?.()).stage);
    if (lastStamp === nextStep) return;
    lastStamp = nextStep;
    lastBoard = lastRead = lastTasks = lastDirectory = inputHistory = inputGoal = baselineId = startingCommit = undefined;
    lastCoordinatorActive = false;
    const guidance = { key: 'main-unbound', title: authority?.teamId ? '工作区不可用' : '主会话尚未绑定',
      subtitle: nextStep, detail: () => [nextStep] };
    return { data: (tab: number): PanelPage => ({ rows: tab === 0 ? [guidance] : [], empty: '暂无可查看的团队记录。' }),
      goal: '', members: [], state: { text: guidance.title, tone: 'muted' as const } };
  }
  return {
    tabs: sharedPanelTabs,
    drillDown: true,
    sample(nativeOnly = false) {
      if (nativeOnly && (!lastBoard ||
          (isDeepStrictEqual(lastTasks, lastCoordinatorActive ? observeTasks?.(lastBoard) : undefined) &&
           isDeepStrictEqual(lastDirectory, directoryTeam?.(lastBoard))))) return;
      let hasGoal = false;
      const snapshot = store.readRecovery((board, db, format) => {
        hasGoal = true;
        if (authority && (authority.teamId ? board.workspace?.goalId !== authority.teamId : board.hostMainSid !== authority.mainSid)) {
          return unbound(board);
        }
        const ws = board.workspace!;
        const currentEpoch = ws.coordinatorLaunch?.runEpoch ?? ws.runEpoch;
        const epoch = authority?.runEpoch ?? currentEpoch;
        const historical = epoch !== currentEpoch;
        // data_version excludes writes made on this connection, including plan-only changes.
        const { data_version, local_changes } = db.query<{ data_version: number; local_changes: number }, []>(
          'SELECT data_version, total_changes() AS local_changes FROM pragma_data_version').get()!;
        const owner = historical ? 'none' : preparationOwnerState(board);
        const owned = !authority || board.hostMainSid === authority.mainSid;
        const stamp = `${ws.goalId}:${ws.runEpoch}:${data_version}:${local_changes}:${owner}:${owned}`;
        const coordinatorActive = owned && !board.closed && owner === 'active';
        const tasks = coordinatorActive ? observeTasks?.(board) : undefined;
        const directory = historical ? undefined : directoryTeam?.(board);
        if (stamp === lastStamp && isDeepStrictEqual(lastTasks, tasks) && isDeepStrictEqual(lastDirectory, directory)) return;
        const selected = dispatchBoard(board, epoch);
        if (!selected) return unbound(board);
        if (inputGoal !== ws.goalId || ws.baselineId !== baselineId) {
          baselineId = ws.baselineId;
          startingCommit = undefined;
          if (baselineId) {
            try { startingCommit = store.baselineReport().head ?? '尚无提交'; }
            catch { /* The Git starting point is unavailable. */ }
          }
        }
        const inputs = historical ? undefined : readPanelInputs(board, db, format, inputGoal === ws.goalId ? inputHistory : undefined);
        const data = createSharedPanelData(selected.board, db, startingCommit, tasks, !owned && owner === 'active' ? 'unknown' : owner, inputs,
          readReport.bind(undefined, ws.goalId, ws.runEpoch), historical ? undefined : authority?.reportIssueAvailable, directory, selected.past);
        inputHistory = inputs;
        inputGoal = ws.goalId;
        lastBoard = !historical && (coordinatorActive || directoryTeam) ? board : undefined;
        lastCoordinatorActive = coordinatorActive;
        lastStamp = stamp;
        lastTasks = tasks;
        lastDirectory = directory;
        if (selected.past) {
          const goal = selected.board.goalPlan?.text ?? selected.past.teamTask;
          return { data, members: [], goal: `${selected.past.teamName ?? ws.goalId} · ${goal}`, revision: selected.past.goalRevision,
            state: { text: `历史派工 · 只读 · #${epoch}`, tone: 'muted' } as const };
        }
        const members = coordinatorActive
          ? [...new Set([...(ws.coordinatorMember ? [ws.coordinatorMember] : []), ...executions(board).flatMap(({ active }) =>
            active?.sid && active.runEpoch === ws.runEpoch ? [active.member] : [])])]
          : [];
        const controlMode = board.control?.mode;
        const paused = board.paused || controlMode && controlMode !== 'running';
        const unverified = !board.closed && (owner === 'unknown' || owner === 'stopped');
        const text = board.closed ? '已归档'
          : paused ? controlMode === 'stopping' ? '正在停止' : controlMode === 'stopped' ? '已停止' : '已暂停'
          : !owned && owner === 'active' ? '其他会话持有 · 只读' : unverified ? '协调者状态待核实'
          : coordinatorActive ? '团队运行中' : '等待协调者';
        const tone = paused || unverified ? 'warning' : coordinatorActive ? 'success' : 'muted';
        const goal = board.goalPlan?.text ?? board.goal;
        const name = authority?.teamId && (teamNameOf(board) ?? ws.goalId);
        return { data, members, goal: name ? `${name} · ${goal}` : goal, revision: board.goalPlan?.revision,
          state: { text, tone } as const };
      });
      return hasGoal ? snapshot : unbound();
    },
  };
}

interface PanelOptions {
  teams(ctx: ExtensionCommandContext): Board[];
  directoryTeam?(board: Board): DirectoryTeam;
  tasks?(ctx: ExtensionCommandContext, board: Board): readonly OmpTaskActivity[] | undefined;
  watchJobs?(refresh: () => void): () => void;
  lifetime?: AbortSignal;
  reportIssueAvailable?(): boolean;
  mainStarting?(teamId?: string): boolean;
}

function initialTeam(boards: Board[], mainSid: string) {
  let pick: Board | undefined;
  let rank = -1;
  for (const board of boards) {
    const ws = board.workspace;
    if (!ws) continue;
    const priority = board.closed ? 0 : board.hostMainSid !== mainSid ? 1 : ws.coordinatorLaunch?.phase === 'admitted' ? 3 : 2;
    if (priority > rank || (priority === rank && (ws.updatedAt ?? 0) > (pick?.workspace?.updatedAt ?? 0))) {
      pick = board;
      rank = priority;
    }
  }
  return pick && panelTarget(pick);
}

/** Registered by Main only. A routed worker or a non-interactive session must never mount UI. */
export function registerSharedPanel(
  pi: Pick<ExtensionAPI, 'registerCommand'>,
  getStore: (ctx: ExtensionCommandContext, teamId?: string) => WorkspaceStore,
  options: PanelOptions,
): void {
  pi.registerCommand('team', {
    description: prompt('commands/team'),
    async handler(args, ctx) {
      if (!isMainThread || ctx.agent.kind !== 'main' || ctx.agent.depth !== 0 || ctx.mode !== 'tui' || !ctx.hasUI) return;
      const selected = args.trim() || undefined;
      if (selected && /\s/.test(selected)) { ctx.ui.notify('Usage: /team [team-name]', 'warning'); return; }
      try {
        const { tasks, teams, watchJobs, lifetime } = options;
        if (lifetime?.aborted) return;
        const mainSid = ctx.sessionManager.getSessionId();
        const file = controlLocation(ctx.cwd).file;
        const panel = <T,>(source: (open: (value: T) => void) => Parameters<typeof createPanelRenderer>[0],
          close: T, observe: (changed: () => void) => () => void, nativeJobs = false) =>
          ctx.ui.custom<T>((ui, _theme, _keybindings, done) =>
            createPanelRenderer(source(done), ui, () => ctx.ui.theme, () => done(close), () => ctx.getAsyncJobSnapshot(), refresh => {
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
              const stopBoard = observe(() => wake(true));
              const stopJobs = nativeJobs ? watchJobs?.(() => wake(false)) : undefined;
              return () => {
                if (stopped) return;
                stopped = true;
                stopBoard();
                stopJobs?.();
              };
            }, lifetime), { overlay: true, fullscreen: true });
        const watchProject = (changed: () => void, teamId?: string) => watchWorkspaceSignals(file, signal => {
          // Project-wide maintenance notifications have no run epoch.
          if (signal.type === 'board' && (!teamId || teamId === signal.goalId || signal.runEpoch === 0)) changed();
        });
        const showTeam = ({ teamId, runEpoch }: PanelTarget) => {
          const store = getStore(ctx, teamId);
          return panel<'switch' | undefined>(open => ({ ...sharedPanelSource(store, tasks && (board => tasks(ctx, board)), {
            mainSid, teamId, runEpoch, directoryTeam: options.directoryTeam, reportIssueAvailable: options.reportIssueAvailable?.() ?? false,
            mainStarting: () => options.mainStarting?.(teamId) ?? false,
          }), switchTeam: () => open('switch') }), undefined, changed => watchProject(changed, teamId), true);
        };
        const boards = teams(ctx);
        let current = selected ? namedPanelTarget(boards, selected) : initialTeam(boards, mainSid);
        while (!lifetime?.aborted) {
          if (current) {
            try {
              if (await showTeam(current) !== 'switch' || lifetime?.aborted) return;
            } catch {
              ctx.ui.notify('无法读取所选团队，请重新选择或用 /workspace 查看工作区。', 'warning');
              current = undefined;
            }
          }
          const projectStore = getStore(ctx);
          const choice = await panel<PanelTarget | undefined>(open => ({
            tabs: ['团队总览'], backLabel: current ? '返回团队' : undefined,
            sample(nativeOnly) {
              if (nativeOnly) return;
              const boards = teams(ctx).filter(board => board.workspace);
              const conflicts = boards.length ? projectStore.readRecovery((_board, db) =>
                branchConflictScopes(db, boards.map(board => board.workspace!.goalId))) : undefined;
              const byTeam = Map.groupBy(conflicts ?? [], conflict => conflict.teamId);
              return createProjectPanelData(boards.flatMap(board => panelTeams(board, mainSid, byTeam.get(board.workspace!.goalId) ?? [])),
                open, options.mainStarting?.() ?? false, current);
            },
          }), current, watchProject);
          if (!choice) return;
          current = choice;
        }
      } catch {
        ctx.ui.notify('Could not inspect the selected workspace. Run /workspace to list current workspaces.', 'warning');
      }
    },
  });
}
