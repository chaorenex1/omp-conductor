import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';
import { realpathSync } from 'node:fs';
import { captureProject, type CaptureOptions, type InitializationSummary } from '../baseline/baseline-capture.ts';
import type { InitializationPlan } from '../baseline/baseline.ts';
import { applyGoalDirection, revokeChangedGoalInputs } from '../planning/control.ts';
import type { Assignment, Board } from '../planning/model.ts';
import { effectiveGoal, goalSource, PlanError, requireActiveAttempt, type ConditionChange, type GoalConditionDefinition,
  type GoalPlan, type GoalSource, type GoalVersion } from '../planning/plan.ts';
import { prompt } from '../resources/prompts.ts';
import { initializationIntentKey, initializationReceiptDigest, pendingInitializationStatus, reconcileEpoch } from '../storage/epoch-recovery.ts';
import type { WorkspaceIntent, WorkspaceLease, WorkspaceStore } from '../storage/workspace-store.ts';
import { toolDisplay } from '../ui/tool-renderer.ts';
import { planToolBlocker } from './plan-tools.ts';
import { response } from './response.ts';

export interface ProjectAuthority {
  root: string;
  store: WorkspaceStore;
  lease: WorkspaceLease;
  approval?: string;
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

/** Continue only the stopped initialization journal explicitly authorized at this launcher startup. */
export async function recoverApprovedStartup(store: WorkspaceStore, approval?: string, options?: CaptureOptions): Promise<void> {
  if (!approval) return;
  options?.signal?.throwIfAborted();
  const board = store.view();
  if (!board.workspace?.coordinator || board.workspace.baselineId || board.closed) return;
  const { goalId, runEpoch } = board.workspace;
  const pending = store.read((_current, db) => pendingInitializationStatus(db, goalId));
  if (!pending) return;
  if (pending.digest !== approval || (pending.key !== initializationIntentKey(approval, runEpoch) && pending.key !== `initialize:${approval}`)) {
    throw new Error('Git initialization approval does not match the pending intent.');
  }
  const result = await reconcileEpoch(store, async lease => {
    const current = store.view();
    if (current.paused || (current.control && current.control.mode !== 'running')) throw new Error('Initialization is paused.');
    const intent = store.pendingInitialization({ goalId: lease.goalId, runEpoch: lease.runEpoch, actorSid: lease.session });
    if (!intent || intent.opKey !== pending.key || initializationReceiptDigest(intent) !== approval) {
      throw new Error('The stopped Git initialization intent changed before recovery.');
    }
    const captured = await captureProject(store, lease, { kind: 'initialize', approval }, options, intent);
    if (captured.state !== 'prepared') throw new Error('Git initialization did not produce a baseline.');
    return { state: 'prepared' };
  });
  if (!result || typeof result !== 'object' || !('state' in result) || result.state !== 'rotated') {
    throw new Error('Git initialization still has an unresolved stopped epoch.');
  }
}

/** Bind existing Git inputs before the coordinator can run any tools. */
export async function prepareStartupBaseline({ root, store, lease, approval }: ProjectAuthority, options?: CaptureOptions): Promise<void> {
  options?.signal?.throwIfAborted();
  store.assertLease(lease);
  const board = store.view();
  if (board.workspace!.baselineId || board.startupBaselineUnavailable) return;
  if (realpathSync.native(root) !== board.workspace!.root) throw new Error('Startup baseline root does not match the coordinator workspace.');
  const prior = board.startupInitialization;
  if (!prior && lease.runEpoch !== 1) {
    store.mutate(state => { state.startupBaselineUnavailable = 'not-captured'; }, lease);
    return;
  }
  const captured = await captureProject(store, lease, { kind: 'startup', captureExisting: !prior }, options);
  if (captured.state === 'existing') {
    store.mutate(state => { state.startupBaselineUnavailable = 'initialized-after-start'; }, lease);
    return;
  }
  if (captured.state === 'prepared') return;
  if (captured.state !== 'proposal') throw new Error('Startup capture produced no baseline or proposal.');
  const { proposal } = captured;
  // A renewed proposal is visible for review, but an old approval never transfers.
  if (!approval) return;
  if (approval !== proposal.digest || (prior && prior.digest !== approval)) {
    throw new Error('Git initialization approval is stale or does not match the startup proposal.');
  }
  if (proposal.blockerCount) throw new Error(proposal.blockers.join('; '));
  const intent: WorkspaceIntent = { goalId: lease.goalId, runEpoch: lease.runEpoch, actorSid: lease.session,
    attemptId: 'coordinator', opKey: initializationIntentKey(approval, lease.runEpoch),
    expectedRevision: store.view().workspace!.goalRev, kind: 'initialization' };
  options?.signal?.throwIfAborted();
  store.beginIntent(intent, { digest: approval });
  const prepared = await captureProject(store, lease, { kind: 'initialize', approval }, options, intent);
  if (prepared.state !== 'prepared') throw new Error('Git initialization did not produce a baseline.');
}

function baselineIssue(board: Board) {
  if (board.workspace?.baselineId) return;
  if (board.startupInitialization && !board.startupBaselineUnavailable) return {
    state: 'initialization_required', message: 'Review the Git initialization proposal and explicitly approve its digest at launcher startup.',
  };
  return { state: 'baseline_unavailable', message: board.startupBaselineUnavailable === 'initialized-after-start' ?
    'Git history was created outside approved startup initialization; it is not the original baseline.' :
    'No Git baseline was captured at startup for this goal.' };
}

function history(board: Board): GoalVersion[] {
  if (board.goalHistory) return board.goalHistory;
  if (!board.goalPlan) return [];
  return [{ goalPlan: board.goalPlan, source: goalSource(board)! }];
}

function completion(board: Board, revision: number | undefined) {
  return board.goalCompletions?.find(item => item.revision === revision);
}

function startupText(board: Board, current: string) {
  if (current === board.goal) return { original: board.goal };
  return { historicalOriginal: board.goal };
}

function currentGoal(board: Board) {
  const { text: goal, revision, source } = effectiveGoal(board);
  return { state: revision === undefined ? 'uncreated' : 'current', goal, ...startupText(board, goal), goalPlan: board.goalPlan,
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
  const previousIntent = board.goalPlan?.intentRevision;
  (board.goalHistory ??= history(board)).push({ goalPlan, source, conditionChanges });
  board.goalPlan = goalPlan;
  if (conditionChanges?.length || goalPlan.intentRevision !== previousIntent) revokeChangedGoalInputs(board, goalPlan.revision);
  return { ...currentGoal(board), state: 'accepted' };
}

export function registerProjectTool(pi: ExtensionAPI, authority: () => ProjectAuthority | ExpertProjectAuthority,
  role: 'coordinator' | 'expert' = 'coordinator') {
  const z = pi.zod;
  const text = z.string().regex(/\S/);
  const revision = z.number().int().positive();
  const rules = z.array(text).optional();
  const exact = z.string().regex(/^\S(?:[\s\S]*\S)?$/);
  const conditions = z.array(z.object({ id: exact, text, memberNames: z.array(exact).min(1).optional() }).strict()).optional();
  const removeConditions = z.array(exact).optional();
  const feedbackSource = z.string().regex(/^feedback:[1-9]\d*$/);
  const detailOffset = z.number().int().nonnegative().optional();
  const readActions = z.enum(['view', 'history']);
  const query = z.object({ action: readActions }).strict();
  const projectAction = z.union([
    query,
    z.object({ action: z.literal('baseline'), detailOffset }).strict(),
    z.object({ action: z.literal('create'), text, source: z.literal('startup'), constraints: rules, exclusions: rules, conditions }).strict(),
    z.object({ action: z.literal('update'), revision, text, source: feedbackSource, constraints: rules, exclusions: rules,
      removeConstraints: rules, removeExclusions: rules, conditions, removeConditions }).strict(),
    z.object({ action: z.literal('complete'), revision }).strict(),
  ]);
  // OMP providers need an object at the root; the tagged union below enforces exact action fields.
  const parameters = role === 'expert' ? query : z.object({ action: z.enum(['baseline', 'create', 'update', 'view', 'history', 'complete']),
    text: text.optional(), revision: revision.optional(), source: z.union([z.literal('startup'), feedbackSource]).optional(),
    constraints: rules, exclusions: rules, removeConstraints: rules, removeExclusions: rules, conditions, removeConditions, detailOffset }).strict();
  pi.registerTool<typeof parameters>({
    name: 'project', label: prompt('tools/project-label'), loadMode: 'essential', approval: 'write', strict: false, parameters,
    description: role === 'expert' ? 'Read the current team goal or its sourced version history.' : prompt('tools/project'),
    ...toolDisplay('project'),
    async execute(call, args) {
      const input = projectAction.parse(args);
      const current = authority();
      const { store } = current;
      const { action } = input;
      try {
        if ('lease' in current) store.assertLease(current.lease);
        if (action === 'view' || action === 'history') return store.read(board => {
          if ('attempt' in current) requireActiveAttempt(board, current.attempt, current.sid);
          return response(action === 'view' ? currentGoal(board) : { ...startupText(board, board.goalPlan?.text ?? board.goal),
            history: history(board).map(item => ({ ...item, completion: completion(board, item.goalPlan.revision) })) });
        });
        if (role === 'expert' || !('lease' in current)) throw new PlanError('Experts can only view the current goal and its history.');
        if (action === 'baseline') {
          const board = store.view();
          if (board.workspace!.baselineId) return response(store.baselineReport(input.detailOffset));
          const issue = baselineIssue(board)!;
          return response(issue.state === 'initialization_required' ? { ...issue, initialization: store.initializationReport(input.detailOffset) } : issue);
        }
        const { goalId, runEpoch, session: actorSid } = current.lease;
        return response(store.applyPlan({ goalId, runEpoch, actorSid }, call, input, board => {
          if (input.action === 'create') {
            if (board.goalPlan) throw new PlanError('A current team goal already exists; update its current revision.');
            if (input.text !== board.goal) throw new PlanError('The initial goal must quote the exact original Main user request.');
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
