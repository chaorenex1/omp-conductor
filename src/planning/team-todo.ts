import { createHash } from 'node:crypto';
import { attemptSuperseded } from './control.ts';
import type { Assignment, Board, Execution, LegacyTeamPlan, TeamPhase, TeamPlan } from './model.ts';
import { executions, PlanError, planExecution, requireActiveAttempt, teamMemberName, type SharedAssignment } from './plan.ts';

export type TodoWrite =
  | { op: 'init'; list: { phase: string; items: string[] }[] }
  | { op: 'append'; revision: number; phase: string; items: string[] }
  | { op: 'start' | 'done' | 'rm' | 'abandon'; revision: number; itemId: string };
export type TodoView = { op?: 'view'; all?: boolean; member?: string; groupId?: string; id?: string };
export type TodoOwner = Pick<TeamPlan, 'ownerKey' | 'member' | 'executionId' | 'group' | 'phase' | 'runEpoch' | 'attemptId'>;
export type PublicTeamPlan = TeamPlan & { historical: boolean; planningGroupId?: string };

export class TodoRevisionError extends PlanError {
  constructor(readonly revision: number) {
    super(`Plan revision conflict: current revision is ${revision}. Use view before retrying.`);
  }
}

function ownerKey(scope: string, goalId: string, ...identity: (string | number)[]) {
  return createHash('sha256').update(JSON.stringify([scope, goalId, ...identity])).digest('hex');
}

function currentWorkspace(board: Board) {
  return !board.closed && !board.workspace?.recovery ? board.workspace : undefined;
}

function coordinatorOwner(board: Board): TodoOwner | undefined {
  const workspace = currentWorkspace(board);
  const session = workspace?.coordinator?.session;
  const member = workspace?.coordinatorMember;
  if (!workspace || !session || !member || session === board.hostMainSid) return undefined;
  const { goalId, runEpoch } = workspace;
  return { ownerKey: ownerKey('coordinator', goalId, runEpoch, session), member, phase: 'coordinator', runEpoch };
}

function currentExpert(board: Board, execution: Execution, attempt: SharedAssignment | undefined) {
  const workspace = currentWorkspace(board);
  if (!workspace?.coordinator || !attempt?.sid || attempt.state !== 'active' ||
      attempt.id !== execution.id || attempt.runEpoch !== workspace.runEpoch || attempt.parentSid !== workspace.coordinator.session ||
      attempt.sid === board.hostMainSid || attempt.sid === workspace.coordinator.session || attempt.group !== execution.groupId ||
      attemptSuperseded(board, execution, attempt)) return undefined;
  const group = board.groups?.find(candidate => candidate.groupId === attempt.group);
  const view = group?.view;
  if (!group || (group.state !== 'active' && group.state !== 'paused') || attempt.generation !== group.mountGeneration ||
      !view || view.epoch !== attempt.runEpoch || view.generation !== attempt.generation || view.cwd !== attempt.cwd ||
      view.rootIdentity !== attempt.rootIdentity || !group.members.some(duty =>
        duty.attemptId === attempt.attemptId && duty.ticketId === execution.id && duty.member === attempt.member &&
        duty.phase === attempt.phase && duty.leftSeq === undefined)) return undefined;
  return group;
}

export function todoOwner(board: Board, actor: { actorSid: string; attempt?: SharedAssignment }): TodoOwner {
  const workspace = currentWorkspace(board);
  if (workspace && actor.actorSid && actor.actorSid !== board.hostMainSid) {
    if (actor.attempt) {
      const attempt = requireActiveAttempt(board, actor.attempt, actor.actorSid);
      const execution = planExecution(board, attempt.id);
      if (currentExpert(board, execution, attempt)) {
        return { ownerKey: ownerKey('expert', workspace.goalId, attempt.runEpoch, attempt.attemptId),
          member: attempt.member, executionId: execution.id, group: attempt.group, phase: attempt.phase,
          runEpoch: attempt.runEpoch, attemptId: attempt.attemptId };
      }
    } else if (actor.actorSid === workspace.coordinator?.session) {
      const owner = coordinatorOwner(board);
      if (owner) return owner;
    }
  }
  throw new PlanError('Only the current coordinator or a bound expert with a current group duty may access team plans.');
}

function isCurrent(board: Board, owner: TodoOwner,
  execution = owner.executionId ? executions(board).find(row => row.id === owner.executionId) : undefined) {
  const workspace = currentWorkspace(board);
  if (!workspace || owner.runEpoch !== workspace.runEpoch) return false;
  if (owner.phase === 'coordinator') return coordinatorOwner(board)?.ownerKey === owner.ownerKey;
  const attempt = execution?.active;
  return !!(execution && attempt && attempt.attemptId === owner.attemptId && attempt.group === owner.group &&
    attempt.member === owner.member && attempt.phase === owner.phase && currentExpert(board, execution, attempt) &&
    ownerKey('expert', workspace.goalId, workspace.runEpoch, attempt.attemptId) === owner.ownerKey);
}

export function assertTodoWritable(board: Board, owner: TodoOwner): void {
  if (!isCurrent(board, owner)) throw new PlanError('This plan owner no longer has a current team duty.');
  if (board.paused || (owner.group !== undefined && board.groups?.some(group => group.groupId === owner.group && group.state === 'paused'))) {
    throw new PlanError('Team plan writes are paused. Use view to read plans.');
  }
}

function phaseName(raw: string) {
  const name = raw.trim();
  if (!name) throw new PlanError('A non-empty phase name is required.');
  return name;
}

function pending(items: string[]): TeamPhase['items'] {
  if (!items.length) throw new PlanError('Supply at least one non-empty task.');
  return items.map(raw => {
    const task = raw.trim();
    if (!task) throw new PlanError('Supply at least one non-empty task.');
    return { itemId: crypto.randomUUID(), task, status: 'pending' };
  });
}

function isPlan(plan: TeamPlan | LegacyTeamPlan): plan is TeamPlan {
  return 'ownerKey' in plan;
}

export function applyTodo(board: Board, owner: TodoOwner, input: TodoWrite): TeamPlan {
  assertTodoWritable(board, owner);
  const matching = board.todos?.findIndex(plan => isPlan(plan) && !plan.legacy && plan.ownerKey === owner.ownerKey) ?? -1;
  const previous = matching < 0 ? undefined : board.todos![matching] as TeamPlan;
  let list: TeamPhase[];
  if (input.op === 'init') {
    if (!input.list.length) throw new PlanError('Supply at least one phase.');
    const phases = new Map<string, TeamPhase['items']>();
    for (const entry of input.list) {
      const phase = phaseName(entry.phase);
      if (phases.has(phase)) throw new PlanError(`Duplicate plan phase: ${phase}.`);
      phases.set(phase, pending(entry.items));
    }
    if (previous) return previous;
    list = Array.from(phases, ([phase, items]) => ({ phase, items }));
  } else {
    if (!previous) throw new PlanError('Initialize your own plan before updating it.');
    if (input.revision !== previous.revision) throw new TodoRevisionError(previous.revision);
    if (input.op === 'append') {
      const phase = phaseName(input.phase);
      const items = pending(input.items);
      const existing = previous.list.findIndex(entry => entry.phase === phase);
      list = previous.list.slice();
      list[existing < 0 ? list.length : existing] = { phase, items: existing < 0 ? items : [...list[existing]!.items, ...items] };
    } else {
      const phaseIndex = previous.list.findIndex(entry => entry.items.some(item => item.itemId === input.itemId));
      if (phaseIndex < 0) throw new PlanError('Unknown item ID in your plan.');
      const phase = previous.list[phaseIndex]!;
      const itemIndex = phase.items.findIndex(item => item.itemId === input.itemId);
      const item = phase.items[itemIndex]!;
      if (((input.op === 'start' || input.op === 'rm') && item.status !== 'pending') ||
          (input.op === 'done' && item.status !== 'pending' && item.status !== 'in_progress')) {
        throw new PlanError(`Cannot apply ${input.op} to a plan item in status ${item.status}.`);
      }
      const items = phase.items.slice();
      if (input.op === 'rm') items.splice(itemIndex, 1);
      else items[itemIndex] = { ...item, status: input.op === 'start' ? 'in_progress' : input.op === 'done' ? 'completed' : 'abandoned' };
      list = previous.list.slice();
      list[phaseIndex] = { phase: phase.phase, items };
    }
  }
  const { ownerKey, member, executionId, group, phase, runEpoch, attemptId } = owner;
  const plan: TeamPlan = { ownerKey, member, executionId, group, phase, runEpoch, attemptId,
    updatedAt: Date.now(), revision: (previous?.revision ?? 0) + 1, list };
  if (matching < 0) (board.todos ??= []).push(plan);
  else board.todos![matching] = plan;
  return plan;
}

function correspondingExecution(board: Board, plan: LegacyTeamPlan) {
  if (!plan.attemptId || plan.runEpoch === undefined) return;
  const associated = (attempt: Assignment | undefined) => attempt?.sid && attempt.attemptId === plan.attemptId &&
    attempt.runEpoch === plan.runEpoch && attempt.member === plan.member && attempt.group === plan.group && attempt.phase === plan.phase;
  return executions(board).find(execution => execution.id === plan.ticket &&
    (associated(execution.active) || execution.history.some(associated)));
}

function legacyPlan(board: Board, plan: LegacyTeamPlan, index: number): TeamPlan {
  const { member, ticket, group, phase, updatedAt } = plan;
  // A display name and ticket are not proof of ownership, even if they currently match.
  const executionId = correspondingExecution(board, plan)?.id;
  const attemptId = executionId ? plan.attemptId : undefined;
  return { member, ticket, executionId, group, phase, updatedAt, runEpoch: attemptId ? plan.runEpoch! : 0, attemptId, legacy: true,
    ownerKey: ownerKey('legacy', board.workspace?.goalId ?? '', index), revision: 0,
    list: plan.list.map(({ phase, items }, phaseIndex) => ({ phase, items: items.map(({ task, status, reason }, itemIndex) =>
      ({ task, status, reason, itemId: `legacy-${phaseIndex + 1}-${itemIndex + 1}` })) })) };
}

export function migrateTodos(board: Board): void {
  if (!board.todos) return;
  board.todos = board.todos.map((plan, index) => {
    if (!isPlan(plan)) return legacyPlan(board, plan, index);
    if (plan.executionId || !plan.ticket) return plan;
    const execution = correspondingExecution(board, plan);
    return execution ? { ...plan, executionId: execution.id } : plan;
  });
}

export function publicTodo(plan: TeamPlan, historical: boolean, planningGroupId?: string): PublicTeamPlan {
  const { member, ticket, executionId, group, phase, updatedAt, runEpoch, attemptId, ownerKey, revision, legacy, list } = plan;
  return { member: teamMemberName(member), ticket: historical ? ticket : undefined, executionId, group,
    phase, updatedAt, runEpoch, attemptId, ownerKey, revision, legacy, list, historical,
    ...(planningGroupId && { planningGroupId }) };
}

function projectPlans(board: Board, matches?: (plan: TeamPlan, execution?: Execution) => boolean): PublicTeamPlan[] {
  const plans: PublicTeamPlan[] = [];
  let byId: Map<string, Execution> | undefined;
  for (const [index, row] of (board.todos ?? []).entries()) {
    const plan = isPlan(row) ? row : legacyPlan(board, row, index);
    if (plan.executionId && !byId) byId = new Map(executions(board).map(execution => [execution.id, execution]));
    const execution = plan.executionId ? byId?.get(plan.executionId) : undefined;
    if (matches && !matches(plan, execution)) continue;
    plans.push(publicTodo(plan, !!plan.legacy || !isCurrent(board, plan, execution), execution?.planningGroupId));
  }
  return plans;
}

export function publicPlans(board: Board): PublicTeamPlan[] {
  return projectPlans(board);
}

export function viewTodos(board: Board, owner: TodoOwner, input: TodoView): PublicTeamPlan[] {
  if (!isCurrent(board, owner)) throw new PlanError('This plan owner no longer has a current team duty.');
  const { all, member, groupId, id } = input;
  if (all && (member !== undefined || groupId !== undefined || id !== undefined)) {
    throw new PlanError('Select all plans or filter by member, groupId, and id.');
  }
  if (all) return publicPlans(board);
  if (member === undefined && groupId === undefined && id === undefined) {
    const own = board.todos?.find((row): row is TeamPlan => isPlan(row) && !row.legacy && row.ownerKey === owner.ownerKey);
    if (!own) return [];
    const group = own.executionId ? planExecution(board, own.executionId).planningGroupId : undefined;
    return [publicTodo(own, false, group)];
  }
  return projectPlans(board, (plan, execution) => (member === undefined || plan.member === member || teamMemberName(plan.member) === member) &&
    (groupId === undefined || plan.group === groupId || execution?.planningGroupId === groupId) &&
    (id === undefined || plan.executionId === id || plan.ticket === id));
}
