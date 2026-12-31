import { expect, test } from 'bun:test';
import type { Board, LegacyTeamPlan } from '../src/planning/model.ts';
import { bindAttempt, closeAttempt, createPlanGroup, logicalGroup, planExecution, startAttempt } from '../src/planning/plan.ts';
import { applyTodo, migrateTodos, publicPlans, todoOwner, TodoRevisionError, viewTodos, type TodoWrite } from '../src/planning/team-todo.ts';
import { beginExecution } from './execution-fixture.ts';

const leadSid = 'coordinator-private-session';
const mainSid = 'main-private-session';
const head = 'a'.repeat(64);

function fixture() {
  const board: Board = { goal: 'Ship pagination', paused: false, closed: false, decisions: [], tickets: [], groups: [], hostMainSid: mainSid,
    workspace: { goalId: 'pagination', root: 'project', rootIdentity: 'device:inode', protocol: 1, runEpoch: 1, goalRev: 7,
      coordinator: { session: leadSid, pid: process.pid }, coordinatorMember: 'Main.PageLead', baselineId: head, head } };
  function assign(id: string, groupId: string, name: string, sid = `expert-private-session-${id}`, member?: string) {
    if (!board.groups?.some(group => group.groupId === groupId)) createPlanGroup(board, groupId, { memberNames: [name] });
    const claim = beginExecution(board, { name, member, parentSid: leadSid });
    const attempt = bindAttempt(board, startAttempt(board, claim, groupId, `view:${groupId}`), sid);
    return { group: logicalGroup(board, attempt.group), execution: planExecution(board, attempt.id), attempt, actor: { actorSid: sid, attempt } };
  }
  return { board, assign, lead: { actorSid: leadSid } };
}

const init: TodoWrite = { op: 'init', list: [{ phase: ' Inspect ', items: ['Read the target', 'Read the target'] },
  { phase: 'Report', items: ['Present findings'] }] };

function legacy(ticket: string): LegacyTeamPlan {
  return { member: 'Main.PageLead.Reader', ticket, group: 'Docs', phase: 'work', updatedAt: 21,
    list: [{ phase: ' Archive ', items: [{ task: 'Read the old draft', status: 'blocked', reason: 'Draft missing' }] }] };
}

test('plans initialize independently, append in order, and preserve the identity of duplicate task text', () => {
  const { board, assign, lead } = fixture();
  const { actor } = assign('T1', 'Docs', 'Reader');
  const coordinator = todoOwner(board, lead);
  const expert = todoOwner(board, actor);
  const overall = applyTodo(board, coordinator, init);
  const first = applyTodo(board, expert, init);
  const [a, b] = first.list[0]!.items;
  expect(first.revision).toBe(1);
  expect([a!.task, b!.task]).toEqual(['Read the target', 'Read the target']);
  expect(a!.itemId).not.toBe(b!.itemId);
  expect(applyTodo(board, expert, { op: 'init', list: [{ phase: 'Ignored', items: ['Do not replace'] }] })).toEqual(first);

  const second = applyTodo(board, expert, { op: 'append', revision: 1, phase: 'Inspect ', items: ['Check references'] });
  const third = applyTodo(board, expert, { op: 'append', revision: 2, phase: 'Review', items: ['Ask the reviewer'] });
  expect(third.list.map(phase => phase.phase)).toEqual(['Inspect', 'Report', 'Review']);
  expect(third.list[0]!.items.map(item => item.task)).toEqual(['Read the target', 'Read the target', 'Check references']);
  expect(third.list[0]!.items.slice(0, 2)).toEqual(second.list[0]!.items.slice(0, 2));

  applyTodo(board, expert, { op: 'start', revision: 3, itemId: b!.itemId });
  const parallel = applyTodo(board, expert, { op: 'start', revision: 4, itemId: a!.itemId });
  expect(parallel.list[0]!.items.map(item => item.status)).toEqual(['in_progress', 'in_progress', 'pending']);
  const complete = applyTodo(board, expert, { op: 'done', revision: 5, itemId: b!.itemId });
  expect(complete.list[0]!.items.map(item => item.status)).toEqual(['in_progress', 'completed', 'pending']);
  expect(complete.list[1]!.items[0]!.status).toBe('pending');
  expect(viewTodos(board, coordinator, {})).toEqual([{ ...overall, member: 'PageLead', historical: false }]);
  expect(viewTodos(board, expert, { op: 'view' })).toEqual([{ ...complete, member: 'Reader', planningGroupId: 'Docs', historical: false }]);
});

test('steps can run across phases and finish in any order without a prior start or an automatic next step', () => {
  const { board, lead } = fixture();
  const owner = todoOwner(board, lead);
  const plan = applyTodo(board, owner, init);
  const [first, second] = plan.list[0]!.items;
  const last = plan.list[1]!.items[0]!;
  const update = (op: 'start' | 'done', itemId: string, revision: number) =>
    applyTodo(board, owner, { op, itemId, revision }).list.map(phase => phase.items.map(item => item.status));
  expect(update('start', last.itemId, 1)).toEqual([['pending', 'pending'], ['in_progress']]);
  expect(update('start', second!.itemId, 2)).toEqual([['pending', 'in_progress'], ['in_progress']]);
  expect(update('done', last.itemId, 3)).toEqual([['pending', 'in_progress'], ['completed']]);
  expect(update('done', first!.itemId, 4)).toEqual([['completed', 'in_progress'], ['completed']]);
  expect(update('done', second!.itemId, 5)).toEqual([['completed', 'completed'], ['completed']]);
});

test('invalid operations and stale revisions do not partially change the plan', () => {
  const { board, lead } = fixture();
  const owner = todoOwner(board, lead);
  expect(() => applyTodo(board, owner, { op: 'append', revision: 0, phase: 'Inspect', items: ['Check'] })).toThrow(/initialize/i);
  for (const list of [[], [{ phase: ' ', items: ['Check'] }], [{ phase: 'Inspect', items: [] }],
    [{ phase: 'Inspect', items: ['Check', ' '] }], [{ phase: 'Inspect', items: ['Check'] }, { phase: ' Inspect ', items: ['Report'] }]]) {
    expect(() => applyTodo(board, owner, { op: 'init', list })).toThrow(/phase|non-empty task/i);
  }
  expect(viewTodos(board, owner, {})).toEqual([]);
  const plan = applyTodo(board, owner, init);
  const item = plan.list[0]!.items[0]!;
  for (const input of [
    { op: 'append', revision: 1, phase: 'Review', items: [' '] },
    { op: 'rm', revision: 1, itemId: 'not-my-item' },
  ] satisfies TodoWrite[]) expect(() => applyTodo(board, owner, input)).toThrow(/non-empty task|unknown item/i);
  const running = applyTodo(board, owner, { op: 'start', revision: 1, itemId: item.itemId });
  expect(() => applyTodo(board, owner, { op: 'done', revision: 1, itemId: item.itemId })).toThrow(TodoRevisionError);
  expect(() => applyTodo(board, owner, { op: 'done', revision: 1, itemId: item.itemId })).toThrow(/current revision is 2.*view/i);
  expect(() => applyTodo(board, owner, { op: 'rm', revision: 2, itemId: item.itemId })).toThrow(/in_progress/);
  const completed = applyTodo(board, owner, { op: 'done', revision: 2, itemId: item.itemId });
  expect(() => applyTodo(board, owner, { op: 'start', revision: 3, itemId: item.itemId })).toThrow(/completed/);
  expect(viewTodos(board, owner, {})).toEqual([{ ...completed, member: 'PageLead', historical: false }]);
  expect(running.list[0]!.items[0]!.status).toBe('in_progress');
});

test('removing the last pending step leaves an initialized plan and does not recycle its ID', () => {
  const { board, lead } = fixture();
  const owner = todoOwner(board, lead);
  const plan = applyTodo(board, owner, { op: 'init', list: [{ phase: 'Read', items: ['Inspect'] }] });
  const old = plan.list[0]!.items[0]!.itemId;
  const empty = applyTodo(board, owner, { op: 'rm', revision: 1, itemId: old });
  expect(empty).toMatchObject({ revision: 2, list: [{ phase: 'Read', items: [] }] });
  expect(applyTodo(board, owner, init)).toEqual(empty);
  const refilled = applyTodo(board, owner, { op: 'append', revision: 2, phase: 'Read', items: ['Inspect'] });
  expect(refilled.list[0]!.items[0]!.itemId).not.toBe(old);
  expect(() => applyTodo(board, owner, { op: 'start', revision: 3, itemId: old })).toThrow(/unknown item/i);
});

test('an expert can abandon every step without changing tickets, active duty or other plans', () => {
  const { board, assign, lead } = fixture();
  const { actor, execution } = assign('T1', 'Docs', 'Reader');
  const owner = todoOwner(board, actor);
  const coordinator = todoOwner(board, lead);
  const other = applyTodo(board, coordinator, init);
  const facts = structuredClone({ tickets: board.tickets, executions: board.executions, groups: board.groups, workspace: board.workspace });
  const plan = applyTodo(board, owner, { op: 'init', list: [{ phase: 'Inspect', items: ['Read', 'Review', 'Report'] }] });
  const [pending, running, complete] = plan.list[0]!.items.map(item => item.itemId);
  applyTodo(board, owner, { op: 'start', revision: 1, itemId: running! });
  applyTodo(board, owner, { op: 'start', revision: 2, itemId: complete! });
  applyTodo(board, owner, { op: 'done', revision: 3, itemId: complete! });
  applyTodo(board, owner, { op: 'abandon', revision: 4, itemId: pending! });
  applyTodo(board, owner, { op: 'abandon', revision: 5, itemId: running! });
  const abandoned = applyTodo(board, owner, { op: 'abandon', revision: 6, itemId: complete! });
  expect(abandoned.list[0]!.items.map(item => item.status)).toEqual(['abandoned', 'abandoned', 'abandoned']);
  expect(viewTodos(board, coordinator, {})).toEqual([{ ...other, member: 'PageLead', historical: false }]);
  expect({ tickets: board.tickets, executions: board.executions, groups: board.groups, workspace: board.workspace }).toEqual(facts);
  expect(execution.active?.state).toBe('active');
});

test('team reads use intersecting selectors, while changes cannot target another owner or expose SIDs', () => {
  const { board, assign, lead } = fixture();
  const reader = assign('T1', 'Docs', 'Reader');
  const reviewer = assign('T2', 'Review', 'Reviewer');
  const coordinator = todoOwner(board, lead);
  const owner = todoOwner(board, reader.actor);
  const other = todoOwner(board, reviewer.actor);
  const overall = applyTodo(board, coordinator, init);
  const mine = applyTodo(board, owner, init);
  const theirs = applyTodo(board, other, init);

  expect(viewTodos(board, owner, { all: true }).map(plan => plan.ownerKey)).toEqual([overall.ownerKey, mine.ownerKey, theirs.ownerKey]);
  const shown = { ...theirs, member: 'Reviewer', planningGroupId: 'Review', historical: false };
  expect(viewTodos(board, owner, { member: 'Reviewer', groupId: reviewer.group.groupId, id: reviewer.execution.id })).toEqual([shown]);
  expect(viewTodos(board, owner, { member: other.member })).toEqual([shown]);
  expect(viewTodos(board, coordinator, { member: 'Reviewer', id: reader.execution.id })).toEqual([]);
  expect(() => viewTodos(board, owner, { all: true, groupId: 'Docs' })).toThrow(/select all/i);
  expect(() => todoOwner(board, { actorSid: mainSid })).toThrow(/current coordinator or a bound expert/i);
  expect(() => todoOwner(board, { actorSid: reader.actor.actorSid, attempt: reviewer.actor.attempt })).toThrow(/bound session/i);
  expect(() => applyTodo(board, owner, { op: 'rm', revision: 1, itemId: theirs.list[0]!.items[0]!.itemId })).toThrow(/unknown item/i);
  expect(viewTodos(board, other, {})).toEqual([shown]);
  const publicJson = JSON.stringify(publicPlans(board));
  for (const sid of [leadSid, mainSid, reader.actor.actorSid, reviewer.actor.actorSid]) expect(publicJson).not.toContain(sid);
});

test('current group membership, binding, and pause are checked before rewriting a personal plan', () => {
  const { board, assign, lead } = fixture();
  const { execution, actor, group } = assign('T1', 'Docs', 'Reader');
  const owner = todoOwner(board, actor);
  const coordinator = todoOwner(board, lead);
  applyTodo(board, owner, init);
  const update: TodoWrite = { op: 'append', revision: 1, phase: 'Report', items: ['Send'] };
  const write = () => applyTodo(board, owner, update);
  group.state = 'paused';
  expect(viewTodos(board, todoOwner(board, actor), {})).toMatchObject([{ historical: false, revision: 1 }]);
  expect(write).toThrow(/paused/i);
  group.state = 'active';
  board.paused = true;
  expect(() => applyTodo(board, coordinator, init)).toThrow(/paused/i);
  expect(viewTodos(board, coordinator, { all: true })).toMatchObject([{ historical: false, revision: 1 }]);
  board.paused = false;

  execution.groupId = 'Different';
  expect(() => todoOwner(board, actor)).toThrow(/stale/i);
  expect(write).toThrow(/no longer/i);
  execution.groupId = group.groupId;
  group.members[0]!.leftSeq = 2;
  expect(() => todoOwner(board, actor)).toThrow(/current group duty/i);
  expect(publicPlans(board)).toMatchObject([{ historical: true, revision: 1 }]);
  delete group.members[0]!.leftSeq;
  group.mountGeneration++;
  expect(() => todoOwner(board, actor)).toThrow(/mount generation/i);
  expect(write).toThrow(/no longer/i);
  group.mountGeneration--;
  group.view!.rootIdentity = 'different-root';
  expect(() => todoOwner(board, actor)).toThrow(/bound workspace root/i);
  expect(write).toThrow(/no longer/i);
  group.view!.rootIdentity = actor.attempt.rootIdentity!;
  board.workspace!.recovery = {};
  expect(() => todoOwner(board, lead)).toThrow(/current coordinator/i);
  expect(write).toThrow(/no longer/i);
  delete board.workspace!.recovery;
  board.closed = true;
  expect(() => todoOwner(board, actor)).toThrow(/current coordinator/i);
  expect(write).toThrow(/no longer/i);
});

test('matching coordinator identities in different teams cannot replay plan ownership', () => {
  const first = fixture();
  const second = fixture();
  second.board.workspace!.goalId = 'other-team';
  const firstOwner = todoOwner(first.board, first.lead);
  const secondOwner = todoOwner(second.board, second.lead);
  const original = applyTodo(first.board, firstOwner, init);
  expect(() => applyTodo(second.board, firstOwner, init)).toThrow(/no longer/i);
  const unrelated = applyTodo(second.board, secondOwner, { op: 'init', list: [{ phase: 'Verify', items: ['Inspect the other team'] }] });
  expect(unrelated.ownerKey).not.toBe(original.ownerKey);
  expect(viewTodos(first.board, firstOwner, {})[0]?.list).toEqual(original.list);
});

test('same-name reassignment and epoch takeover leave previous owners historical', () => {
  const { board, assign, lead } = fixture();
  const first = assign('T1', 'Docs', 'Reader');
  const oldOwner = todoOwner(board, first.actor);
  const originalLead = applyTodo(board, todoOwner(board, lead), init);
  const oldPlan = applyTodo(board, oldOwner, init);
  closeAttempt(board, first.attempt, 'interrupt');
  expect(() => todoOwner(board, first.actor)).toThrow(/stale|closed/i);

  const retry = assign('second', 'Docs', 'Reader');
  const newOwner = todoOwner(board, retry.actor);
  expect(viewTodos(board, newOwner, {})).toEqual([]);
  const newPlan = applyTodo(board, newOwner, init);
  expect(newPlan.ownerKey).not.toBe(oldPlan.ownerKey);
  expect(() => applyTodo(board, oldOwner, init)).toThrow(/no longer/i);
  expect(viewTodos(board, newOwner, { member: 'Reader' })).toMatchObject([
    { attemptId: first.attempt.attemptId, historical: true }, { attemptId: retry.attempt.attemptId, historical: false },
  ]);
  expect(viewTodos(board, newOwner, { id: first.execution.id })).toMatchObject([
    { attemptId: first.attempt.attemptId, historical: true }, { attemptId: retry.attempt.attemptId, historical: false },
  ]);

  const workspace = board.workspace!;
  workspace.runEpoch++;
  workspace.coordinator = { session: 'new-coordinator-session', pid: process.pid };
  expect(() => todoOwner(board, lead)).toThrow(/current coordinator/i);
  expect(() => applyTodo(board, newOwner, init)).toThrow(/no longer/i);
  const successor = todoOwner(board, { actorSid: workspace.coordinator.session });
  const newLead = applyTodo(board, successor, init);
  expect(newLead.ownerKey).not.toBe(originalLead.ownerKey);
  expect(publicPlans(board).map(plan => [plan.runEpoch, plan.historical])).toEqual([[1, true], [1, true], [1, true], [2, false]]);
});

test('legacy display is stable during migration and does not grant ownership by name', () => {
  const { board, assign, lead } = fixture();
  const { actor, execution, attempt } = assign('T1', 'Docs', 'Reader');
  expect(publicPlans(board)).toEqual([]);
  const historical = { ...legacy(execution.id), group: attempt.group };
  board.todos = [historical, { ...historical, attemptId: attempt.attemptId, runEpoch: attempt.runEpoch },
    { ...historical, attemptId: attempt.attemptId, runEpoch: attempt.runEpoch, group: 'Unrelated' }];
  const before = publicPlans(board);
  expect(before.map(plan => [plan.legacy, plan.historical, plan.attemptId])).toEqual([
    [true, true, undefined], [true, true, attempt.attemptId], [true, true, undefined],
  ]);
  expect(before[0]!.list[0]).toMatchObject({ phase: ' Archive ', items: [{ task: 'Read the old draft', status: 'blocked', reason: 'Draft missing' }] });
  expect(before[0]!.ownerKey).not.toBe(before[1]!.ownerKey);
  migrateTodos(board);
  expect(publicPlans(board)).toEqual(before);
  expect(execution).toMatchObject({ status: 'running', version: 1 });
  expect(board.tickets).toEqual([]);
  const owner = todoOwner(board, actor);
  expect(viewTodos(board, owner, {})).toEqual([]);
  applyTodo(board, owner, init);
  const all = viewTodos(board, todoOwner(board, lead), { all: true });
  expect(all.slice(0, 3)).toEqual(before);
  expect(all[3]).toMatchObject({ legacy: undefined, historical: false, revision: 1 });
});
