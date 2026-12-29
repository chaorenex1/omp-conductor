import { expect, test } from 'bun:test';
import type { Board, TicketRecord } from '../src/planning/model.ts';
import { beginNativeAttempt, bindAttempt, closeAttempt, createPlanGroup, currentGoalContext, ensureMainBranch, executions, executionStatus,
  logicalGroup, pausePlanGroup, planExecution, requireActiveAttempt, reserveNativeBranch, revisePlanGroup, startAttempt } from '../src/planning/plan.ts';

const lead = 'coordinator-session';
const parentMember = 'Main.PageLead';
const head = 'a'.repeat(64);
const next = 'b'.repeat(64);
const input = (name: string, spawnKey = name) => ({ name, role: 'task', parentMember, parentSid: lead, callId: 'native-call', spawnKey });

function fixture(): Board {
  return { goal: 'Ship pagination', projectGoal: 'Improve navigation', paused: false, closed: false, tickets: [], decisions: [], hostMainSid: 'main-session',
    workspace: { goalId: 'pagination', root: 'project', rootIdentity: 'device:inode', protocol: 1, runEpoch: 1, goalRev: 0,
      coordinator: { session: lead, pid: process.pid }, coordinatorMember: parentMember, baselineId: head, head } };
}

test('planned experts never share a branch, and only later forks see the newly committed mainline', () => {
  const board = fixture();
  const planning = createPlanGroup(board, 'Backend', { memberNames: ['Author', 'Runner'] });
  const main = ensureMainBranch(board);
  const author = beginNativeAttempt(board, input('Author'));
  const runner = beginNativeAttempt(board, input('Runner'));
  const first = bindAttempt(board, startAttempt(board, author, 'author-root', 'author-device'), 'author-sid');
  const second = bindAttempt(board, startAttempt(board, runner, 'runner-root', 'runner-device'), 'runner-sid');
  expect(first.group).not.toBe(second.group);
  for (const attempt of [first, second]) {
    expect(logicalGroup(board, attempt.group)).toMatchObject({ kind: 'branch', fork: head, head });
    expect(planExecution(board, attempt.id).planningGroupId).toBe(planning.groupId);
  }
  expect(main.groupId).toBe('main');
  expect(planning.view).toBeUndefined();
  expect(() => requireActiveAttempt(board, first, second.sid!, true)).toThrow(/bound session/);

  main.head = board.workspace!.head = next;
  const later = beginNativeAttempt(board, input('Verifier', 'later'));
  expect(later.group).not.toBe(first.group);
  expect(logicalGroup(board, later.group)).toMatchObject({ fork: next, head: next });
  expect(logicalGroup(board, first.group)).toMatchObject({ fork: head, head });
  expect(board.tickets).toEqual([]);
});

test('branch reservation pins the fork even if mainline advances before the child enters', () => {
  const board = fixture();
  const request = input('Author');
  const reserved = reserveNativeBranch(board, request);
  expect(executions(board)).toEqual([]);
  ensureMainBranch(board).head = board.workspace!.head = next;
  const attempt = beginNativeAttempt(board, request, reserved);
  expect(attempt).toEqual(reserved);
  expect(logicalGroup(board, attempt.group)).toMatchObject({ head, fork: head });
  expect(beginNativeAttempt(board, request)).toEqual(attempt);
});

test('the same expert name reopens its committed head and original fork in the next epoch', () => {
  const board = fixture();
  const claim = beginNativeAttempt(board, input('Author'));
  const attempt = bindAttempt(board, startAttempt(board, claim, 'old-root', 'old-device'), 'old-session');
  const group = logicalGroup(board, attempt.group);
  group.head = 'c'.repeat(64);
  group.checkpointId = 'retained-draft';
  closeAttempt(board, attempt, 'interrupt');
  const retry = { ...input('Author', 'retry'), member: `${parentMember}.Author2` };
  board.workspace!.runEpoch++;
  ensureMainBranch(board).head = board.workspace!.head = next;
  const reserved = reserveNativeBranch(board, retry);
  expect(reserved).toMatchObject({ id: attempt.id, group: attempt.group, runEpoch: 2, authRev: 2, member: `${parentMember}.Author2` });
  expect(reserved.attemptId).not.toBe(attempt.attemptId);
  expect(logicalGroup(board, reserved.group)).toMatchObject({ head: group.head, fork: head, checkpointId: 'retained-draft' });
  group.mountGeneration++;
  const newer = beginNativeAttempt(board, retry, { ...reserved, generation: group.mountGeneration });
  const admitted = bindAttempt(board, startAttempt(board, newer, 'new-root', 'new-device'), 'new-session');
  expect(() => requireActiveAttempt(board, attempt, admitted.sid!)).toThrow(/stale/);
  expect(executions(board)).toHaveLength(1);
});

test('named expert recovery rejects concurrent or ambiguous work and forks afresh after a completed result', () => {
  const board = fixture();
  createPlanGroup(board, 'Backend2');
  const claim = beginNativeAttempt(board, input('Author2'));
  expect(() => reserveNativeBranch(board, input('Author2', 'same-name'))).toThrow(/already has an active execution/);
  const first = bindAttempt(board, startAttempt(board, claim, 'first-root', 'first-device'), 'first-sid');
  closeAttempt(board, first, 'submit', 'Completed the named expert task');
  const next = beginNativeAttempt(board, input('Author2', 'new-work'));
  expect(next.id).not.toBe(first.id);
  expect(next.group).not.toBe(first.group);
  closeAttempt(board, next, 'interrupt');
  const legacy = beginNativeAttempt(board, input('Legacy'));
  closeAttempt(board, legacy, 'interrupt');
  planExecution(board, legacy.id).name = 'Author2'; // A board saved before names were unique.
  expect(() => reserveNativeBranch(board, input('Author2', 'ambiguous'))).toThrow(/recovery is ambiguous/);
});

test('untrusted parents, duplicate child entry and late old-epoch routes cannot replace an attempt', () => {
  const board = fixture();
  const request = input('Reader');
  expect(() => beginNativeAttempt(board, { ...request, parentSid: 'foreign' })).toThrow(/current coordinator/);
  expect(() => beginNativeAttempt(board, { ...request, member: 'Unrelated.Reader' })).toThrow(/direct child/);
  expect(board.groups).toBeUndefined();
  const claim = beginNativeAttempt(board, request);
  const starting = startAttempt(board, claim, 'group-root', 'group-device');
  expect(() => bindAttempt(board, { ...starting, rootIdentity: 'wrong-device' }, 'reader-sid')).toThrow(/not claimable/);
  closeAttempt(board, starting, 'unknown');
  expect(executionStatus(planExecution(board, claim.id))).toBe('unknown');
  const bound = bindAttempt(board, starting, 'reader-sid');
  expect(() => bindAttempt(board, starting, 'late-sid')).toThrow(/not claimable/);
  board.workspace!.runEpoch++;
  expect(() => beginNativeAttempt(board, request)).toThrow(/retired/);
  expect(() => requireActiveAttempt(board, bound, 'reader-sid')).toThrow(/stale/);
});

test('planning group pause, roster edits and ticket edits do not change a live branch or gate a new expert', () => {
  const board = fixture();
  const planning = createPlanGroup(board, 'Backend', { memberNames: ['Writer', 'NewWorker'] });
  const ticket: TicketRecord = { id: 'T1', name: 'Writer', title: 'Ticket only', brief: '', depends: ['missing'],
    groupId: planning.groupId, recordRev: 1, recordStatus: 'blocked' };
  board.tickets.push(ticket);
  const claim = beginNativeAttempt(board, input('Writer'));
  const active = bindAttempt(board, startAttempt(board, claim, 'writer-root', 'writer-device'), 'writer-sid');
  revisePlanGroup(board, planning.groupId, planning.planRev, { memberNames: ['NewWorker'] });
  pausePlanGroup(board, planning.groupId, planning.planRev, true);
  ticket.recordStatus = 'cancelled';
  const newWorker = beginNativeAttempt(board, input('NewWorker'));
  expect(newWorker.group).not.toBe(active.group);
  expect(requireActiveAttempt(board, active, 'writer-sid', true)).toEqual(active);
  closeAttempt(board, active, 'submit', 'Verified the backend result');
  expect(planExecution(board, active.id).history).toMatchObject([{ state: 'sealed', group: active.group,
    report: { outcome: 'submit', evidence: [] } }]);
});

test('goal context preserves scoped constraints and refuses malformed saved instructions', () => {
  const board = fixture();
  board.goalPlan = { text: 'Implement and test pagination', revision: 3, conditions: [
    { id: 'all', text: 'Keep public names', revision: 1 },
    { id: 'writer', text: 'Use synthetic cases', revision: 3, memberNames: ['Writer'] },
    { id: 'reader', text: 'Record the public inputs', revision: 2, memberNames: ['Reader'] },
  ] };
  const claim = beginNativeAttempt(board, input('Writer'));
  expect(claim.conditionRevisions).toEqual({ all: 1, writer: 3 });
  expect(currentGoalContext(board)).toContain('Condition writer (revision 3; members: Writer): Use synthetic cases');
  board.goalPlan.conditions[0]!.revision = 0;
  expect(currentGoalContext(board)).toMatch(/invalid or missing.*reconcile status/s);
  expect(currentGoalContext(board)).not.toContain(board.goalPlan.text);
});
