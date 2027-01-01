import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';
import { realpathSync } from 'node:fs';
import { captureProject, verifyResumedBaseline, type CaptureOptions, type InitializationSummary } from '../baseline/baseline-capture.ts';
import type { InitializationPlan } from '../baseline/baseline-legacy.ts';
import { applyGoalDirection } from '../planning/control.ts';
import type { Assignment, Board } from '../planning/model.ts';
import { mainBranchId } from '../planning/names.ts';
import { effectiveGoal, goalHistory, PlanError, recordGoal, requireActiveAttempt, teamMemberName, type ConditionChange, type GoalConditionDefinition,
  type GoalPlan, type GoalSource } from '../planning/plan.ts';
import { deliverTeam } from '../publication/team-delivery.ts';
import { prompt } from '../resources/prompts.ts';
import { teamNameOf, type WorkspaceLease, type WorkspaceStore } from '../storage/workspace-store.ts';
import { toolDisplay } from '../ui/tool-renderer.ts';
import { saveBranch } from '../workspace/branch-state.ts';
import { protectDeliveredPaths } from '../workspace/checkpoints.ts';
import type { Workspace } from '../workspace/workspace.ts';
import { boardResponse } from './board-response.ts';
import { planToolBlocker } from './plan-tools.ts';
import { response } from './response.ts';

export interface ProjectAuthority {
  root: string;
  store: WorkspaceStore;
  lease: WorkspaceLease;
  workspace?: Workspace;
  runTool?<T>(run: (shutdown: AbortSignal) => Promise<T>): Promise<T>;
}

type ExpertProjectAuthority = { store: WorkspaceStore; attempt: Assignment; sid: string };
type GoalCompletion = { revision: number; completedAt: number };

declare module '../planning/model.ts' {
  interface Board {
    goalCompletions?: GoalCompletion[];
    startupInitialization?: InitializationPlan | InitializationSummary;
    startupBaselineUnavailable?: 'not-captured' | 'initialized-after-start';
  }
}

/** Bind existing Git inputs before the coordinator can run any tools. */
export async function prepareStartupBaseline({ root, store, lease }: Pick<ProjectAuthority, 'root' | 'store' | 'lease'>,
  options?: CaptureOptions): Promise<void> {
  options?.signal?.throwIfAborted();
  store.assertLease(lease);
  const board = store.view();
  const ws = board.workspace!;
  if (realpathSync.native(root) !== ws.root) throw new Error('Startup baseline root does not match the coordinator workspace.');
  if (ws.baselineId) return verifyResumedBaseline(store, lease, options);
  if (!ws.nativeScope && lease.runEpoch !== 1) {
    throw new Error('No Git baseline was captured at startup for this historical team; start a new team in a Git worktree.');
  }
  await captureProject(store, lease, options);
}

function baselineIssue(board: Board) {
  if (board.workspace?.baselineId) return;
  return { state: 'baseline_unavailable', message: 'No Git baseline was captured at startup for this team. A Git worktree on a local branch is required, not a first commit.' };
}

function completion(board: Board, revision: number | undefined) {
  return board.goalCompletions?.find(item => item.revision === revision);
}

function startupText(board: Board) {
  return { teamId: board.workspace?.goalId, teamName: teamNameOf(board), teamTask: board.goal, projectGoal: board.projectGoal ?? board.goal };
}

function currentGoal(board: Board) {
  const { text: goal, revision, source } = effectiveGoal(board);
  return { state: revision === undefined ? 'uncreated' : 'current', goal, ...startupText(board), goalPlan: board.goalPlan,
    source, completion: completion(board, revision), baselineIssue: baselineIssue(board) };
}

function requirements(previous: string[] | undefined, added: string[] | undefined, removed: string[] | undefined) {
  if (!added?.length && !removed?.length) return previous;
  const values = new Set(previous);
  for (const item of removed ?? []) {
    if (!values.delete(item)) throw new PlanError(`No active constraint or exclusion matches: ${item}`);
  }
  for (const item of added ?? []) values.add(item);
  return [...values];
}

function reviseConditions(previous: GoalPlan['conditions'], revision: number,
  upserts?: GoalConditionDefinition[], removals?: string[]) {
  if (!upserts?.length && !removals?.length) return { conditions: previous };
  const active = new Map(previous.map(condition => [condition.id, condition]));
  const touched = new Set<string>();
  const conditionChanges: ConditionChange[] = [];
  function touch(id: string) {
    if (touched.has(id)) throw new PlanError(`Condition ${id} may be changed only once per update.`);
    touched.add(id);
  }
  for (const id of removals ?? []) {
    touch(id);
    const prior = active.get(id);
    if (!prior) throw new PlanError(`No active condition matches: ${id}`);
    active.delete(id);
    conditionChanges.push({ id, previousRevision: prior.revision });
  }
  for (const definition of upserts ?? []) {
    const { id, text, memberNames } = definition;
    touch(id);
    if (memberNames && new Set(memberNames).size !== memberNames.length) {
      throw new PlanError(`Duplicate native member name in condition ${id}.`);
    }
    const prior = active.get(id);
    if (prior?.text === text && prior.memberNames?.length === memberNames?.length &&
        (!memberNames || memberNames.every(name => prior.memberNames?.includes(name)))) continue;
    active.set(id, { ...prior, ...definition, memberNames, revision });
    conditionChanges.push({ id, previousRevision: prior?.revision, revision });
  }
  return conditionChanges.length ? { conditions: [...active.values()], conditionChanges } : { conditions: previous };
}

function sameRules(left?: string[], right?: string[]) {
  if (left === right) return true;
  if ((left?.length ?? 0) !== (right?.length ?? 0)) return false;
  return !left || left.every(item => right?.includes(item));
}

function expectRevision(board: Board, revision: number) {
  if (!board.goalPlan) throw new PlanError('Create the current team goal first.');
  if (board.goalPlan.revision !== revision) throw new PlanError(`Stale goal plan; expected revision ${board.goalPlan.revision}.`);
  return board.goalPlan;
}

function appendGoal(board: Board, goalPlan: GoalPlan, source: GoalSource, conditionChanges?: ConditionChange[]) {
  recordGoal(board, goalPlan, source, conditionChanges);
  return { ...currentGoal(board), state: 'accepted' };
}

export function registerProjectTool(pi: ExtensionAPI, authority: () => ProjectAuthority | ExpertProjectAuthority,
  role: 'coordinator' | 'expert' = 'coordinator', messaging = false) {
  const z = pi.zod;
  const text = z.string().regex(/\S/);
  const revision = z.number().int().positive();
  const rules = z.array(text).optional();
  const exact = z.string().regex(/^\S(?:[\s\S]*\S)?$/);
  const conditions = z.array(z.object({ id: exact, text, memberNames: z.array(exact).min(1).optional() }).strict()).optional();
  const removeConditions = z.array(exact).optional();
  const feedbackSource = z.string().regex(/^feedback:[1-9]\d*$/);
  const detailOffset = z.number().int().nonnegative().optional();
  const selection = { paths: z.array(text).optional(), opKey: exact.optional() };
  const readActions = z.enum(['view', 'history']);
  const query = z.object({ action: readActions }).strict();
  const projectAction = z.union([
    query,
    z.object({ action: z.literal('baseline'), detailOffset }).strict(),
    z.object({ action: z.literal('create'), text, source: z.literal('startup'), constraints: rules, exclusions: rules, conditions }).strict(),
    z.object({ action: z.literal('update'), revision, text, source: feedbackSource, constraints: rules, exclusions: rules,
      removeConstraints: rules, removeExclusions: rules, conditions, removeConditions }).strict(),
    z.object({ action: z.literal('complete'), revision }).strict(),
    z.object({ action: z.literal('save'), ...selection }).strict(),
    z.object({ action: z.literal('deliver'), ...selection }).strict(),
  ]);
  // OMP providers need an object at the root; the tagged union below enforces exact action fields.
  const parameters = role === 'expert' ? query : z.object({ action: z.enum(['baseline', 'create', 'update', 'view', 'history', 'complete', 'save', 'deliver']),
    text: text.optional(), revision: revision.optional(), source: z.union([z.literal('startup'), feedbackSource]).optional(),
    constraints: rules, exclusions: rules, removeConstraints: rules, removeExclusions: rules, conditions, removeConditions, detailOffset,
    ...selection }).strict();
  pi.registerTool<typeof parameters>({
    name: 'project', label: prompt('tools/project-label'), loadMode: 'essential', approval: 'write', strict: false, parameters,
    get description() {
      return prompt('tools/project', { role, messaging, tools: pi.getActiveTools(), fileSelection: prompt('tools/file-selection') });
    },
    ...toolDisplay('project'),
    async execute(call, args, signal) {
      const input = projectAction.parse(args);
      const current = authority();
      const { store } = current;
      const { action } = input;
      try {
        if ('lease' in current) store.assertLease(current.lease);
        if (action === 'view' || action === 'history') return store.read(board => {
          const attempt = 'attempt' in current ? requireActiveAttempt(board, current.attempt, current.sid) : undefined;
          const result = action === 'view' ? currentGoal(board) : { ...startupText(board),
            dispatchHistory: board.dispatchHistory?.map(({ snapshot, ...dispatch }) => dispatch),
            history: goalHistory(board).map(item => ({ ...item, completion: completion(board, item.goalPlan.revision) })) };
          return response(attempt ? { ...result, expertName: teamMemberName(attempt.member),
            expertTask: attempt.task, expertContext: attempt.context } : result);
        });
        if (role === 'expert' || !('lease' in current)) throw new PlanError('Experts can only view the current goal and its history.');
        if (action === 'baseline') {
          const board = store.view();
          if (board.workspace!.baselineId) return response(store.baselineReport(input.detailOffset));
          return response(baselineIssue(board)!);
        }
        const { goalId, runEpoch, session: actorSid } = current.lease;
        if (input.action === 'save') {
          const { workspace } = current;
          if (!workspace || !current.runTool) throw new PlanError('Saving requires the coordinator’s mounted mainline.');
          store.assertProduction(current.lease);
          const authorize = (board: Board) => {
            if (board.closed || board.paused || (board.control && board.control.mode !== 'running')) {
              throw new PlanError('This team is not open for saving mainline changes.');
            }
            const member = board.workspace?.coordinatorMember;
            if (!member) throw new PlanError('The active coordinator has no contribution identity.');
            return member;
          };
          const { contributor, main } = store.read(board => ({ contributor: authorize(board), main: mainBranchId(board) }), current.lease);
          const opKey = input.opKey ?? call;
          const result = await current.runTool(shutdown => saveBranch(store, workspace, current.lease, main, contributor, input.paths, opKey,
            signal ? AbortSignal.any([signal, shutdown]) : shutdown, authorize));
          return response({ teamId: goalId, opKey, ...result });
        }
        if (input.action === 'deliver') {
          if (!current.runTool) throw new PlanError('Only the active workspace owner can deliver team changes.');
          const opKey = input.opKey ?? call;
          const result = await current.runTool(async shutdown => {
            const delivered = await deliverTeam(store, current.lease, input.paths, opKey, signal ? AbortSignal.any([signal, shutdown]) : shutdown);
            if (current.workspace) await protectDeliveredPaths(store, current.workspace, current.lease, delivered.accepted);
            return delivered;
          });
          return boardResponse(result, {}, { action: 'delivery', key: opKey });
        }
        signal?.throwIfAborted();
        return response(store.applyPlan({ goalId, runEpoch, actorSid }, call, input, board => {
          if (input.action === 'create') {
            if (board.goalPlan) throw new PlanError('A current team goal already exists; update its current revision.');
            const { conditions, conditionChanges } = reviseConditions([], 1, input.conditions);
            const constraints = requirements(undefined, input.constraints, undefined);
            const exclusions = requirements(undefined, input.exclusions, undefined);
            return appendGoal(board, { text: input.text, revision: 1, conditions, constraints, exclusions,
              intentRevision: constraints?.length || exclusions?.length ? 1 : undefined }, { kind: 'startup', text: board.goal }, conditionChanges);
          }
          if (input.action === 'update') {
            const prior = expectRevision(board, input.revision);
            const revision = prior.revision + 1;
            const constraints = requirements(prior.constraints, input.constraints, input.removeConstraints);
            const exclusions = requirements(prior.exclusions, input.exclusions, input.removeExclusions);
            const { conditions, conditionChanges } = reviseConditions(prior.conditions, revision, input.conditions, input.removeConditions);
            const intentRevision = input.text !== prior.text || !sameRules(constraints, prior.constraints) || !sameRules(exclusions, prior.exclusions)
              ? revision : prior.intentRevision;
            const next = { ...prior, text: input.text, revision, constraints, exclusions, conditions, intentRevision };
            const record = applyGoalDirection(board, Number(input.source.slice('feedback:'.length)));
            return appendGoal(board, next, { kind: 'feedback', feedbackId: record.feedbackId, text: record.text }, conditionChanges);
          }
          if (input.action === 'complete') {
            const goalPlan = expectRevision(board, input.revision);
            if (!completion(board, goalPlan.revision)) {
              (board.goalCompletions ??= []).push({ revision: goalPlan.revision, completedAt: Date.now() });
            }
            return { ...currentGoal(board), state: 'completed' };
          }
          throw new Error('Read-only project action entered goal mutation.');
        }));
      } catch (error) { return planToolBlocker(error); }
    },
  });
}
