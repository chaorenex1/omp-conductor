import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from '@oh-my-pi/pi-coding-agent';
import * as zod from '@oh-my-pi/omptype/zod';
import { openWorkspaceStore, type WorkspaceLease } from '../src/storage/workspace-store.ts';
import { registerSupervision } from '../src/tools/supervise.ts';
import { coordinatorMonitor } from '../src/supervision/monitor.ts';
import { latestGitReport, type NativeTaskRow } from '../src/supervision/reports.ts';
import { bindAttempt, closeAttempt, planExecution, startAttempt } from '../src/planning/plan.ts';
import { applyTodo, todoOwner } from '../src/planning/team-todo.ts';
import { confirmControlStopped, revokeChangedGoalInputs } from '../src/planning/control.ts';
import { submitUserFeedback } from '../src/tools/feedback.ts';
import { beginExecution } from './execution-fixture.ts';

const claim = { summary: 'All work done', evidence: ['Author statement'], next: 'Deliver' };
const report = { action: 'report', ...claim };
const adjust = { action: 'feedback', reportId: 1, decision: 'adjust', summary: 'Investigate the blocker', evidence: ['T1 is blocked'] };
const confirm = { ...adjust, decision: 'confirm', summary: 'I read the report' };
const inspect = { action: 'inspect', reportId: 1 };
function toolRunner(register: (pi: ExtensionAPI) => void) {
  type Tool = ToolDefinition<zod.ZodLikeSchema<unknown>>;
  let tool: Tool;
  const pi = { zod, registerTool(item: Tool) { tool = item; } } as unknown as ExtensionAPI;
  register(pi);
  return async (input: unknown) => (await tool.execute('fixture', tool.parameters.parse(input), undefined, undefined, {} as ExtensionContext)).details;
}
function fixture(nativeTasks?: () => readonly NativeTaskRow[]) {
  const root = mkdtempSync(join(tmpdir(), 'conductor-supervision-'));
  const store = openWorkspaceStore(root, 'local');
  store.start('Make clearing the search reliable');
  const lease = store.claimCoordinator('owner');
  store.mutate(board => { board.hostMainSid = 'main'; board.workspace!.coordinatorMember = 'SearchLead'; }, lease);
  const mainStore = openWorkspaceStore(root, 'local');
  function tools(sid: string, lease?: WorkspaceLease, projection = lease ? store : mainStore) {
    return toolRunner(pi => registerSupervision(pi, () => ({ store: projection, sid, lease }), nativeTasks));
  }
  const { goalId } = lease;
  const inputs = { inspect: { ...inspect, goalId }, adjust: { ...adjust, goalId }, confirm: { ...confirm, goalId } };
  return { root, store, lease, mainStore, tools, inputs, main: tools('main'), coordinator: tools('owner', lease), outsider: tools('other'),
    [Symbol.dispose]() { mainStore.close(); store.close(); rmSync(root, { recursive: true, force: true }); } };
}

test('periodic and milestone reports keep flowing with a silent Main and coalesce coordinator notices', async () => {
  using f = fixture();
  const { store, lease, main, mainStore, inputs: { inspect } } = f;
  const start = Date.now();
  const notices: number[] = [];
  const watch = coordinatorMonitor(store, lease, id => notices.push(id), start);
  const initial = store.view();
  watch(initial, start + 179999);
  expect(store.view().supervision).toBeUndefined();
  watch(initial, start + 180000);
  watch(initial, start + 180000);
  expect(mainStore.view().supervision?.current).toMatchObject({ id: 1, reason: 'interval', coordinator: 'SearchLead' });
  expect(store.view().workspace!.goalRev).toBe(initial.workspace!.goalRev);
  store.mutate(board => {
    applyTodo(board, todoOwner(board, { actorSid: lease.session }), { op: 'init', list: [{ phase: 'Read', items: ['Inspect evidence'] }] });
    board.tickets.push({ id: 'not-an-execution', name: 'Record', title: 'Notes', brief: 'A business record', depends: [], recordStatus: 'blocked' });
  }, lease);
  watch(store.view(), start + 180001);
  expect(notices).toEqual([1]);
  store.mutate(board => {
    board.goalPlan = { revision: 1, text: 'Verify the revised search behavior', conditions: [] };
    board.goalCompletions = [{ revision: 1, completedAt: start + 180002 }];
  }, lease);
  watch(store.view(), start + 180002);
  watch(store.view(), start + 180003);
  watch(store.view(), start + 360002);
  expect(notices).toEqual([1, 2, 3]);
  expect(mainStore.view().supervision).toMatchObject({
    current: { id: 3, reason: 'interval' },
    history: [{ id: 1, reason: 'interval' }, { id: 2, reason: 'milestone' }],
  });
  expect(await main(inspect)).toMatchObject({ report: { id: 1, reason: 'interval' }, changedSinceReport: true, totalPlans: 1,
    totalExecutions: 0, totalTickets: 1, goal: 'Verify the revised search behavior', completion: { revision: 1 } });
  store.mutate(board => {
    board.workspace!.head = 'head';
    const reserved = beginExecution(board, { name: 'Search', parentSid: lease.session });
    const attempt = bindAttempt(board, startAttempt(board, reserved, 'view', 'root'), 'blocked-expert');
    closeAttempt(board, attempt, 'blocked', 'Cannot run browser offline', ['Missing browser']);
  }, lease);
  watch(store.view(), start + 360003);
  expect(notices).toEqual([1, 2, 3, 4]);
  expect(mainStore.view().supervision?.current).toMatchObject({ reason: 'blocker',
    evidence: expect.arrayContaining(['Search: Cannot run browser offline']) });
});

test('supervision reports keep OMP activity, plans and ticket records separate from actual handoff', async () => {
  const jobs: NativeTaskRow[] = [];
  using f = fixture(() => jobs);
  const { store, lease, main, coordinator, inputs: { inspect } } = f;
  const nativeJob = { id: 'native-task', generation: 2 };
  const attempt = store.mutate(board => {
    board.workspace!.head = 'head';
    const reserved = beginExecution(board, { name: 'ReadSearch', parentSid: lease.session });
    const active = bindAttempt(board, startAttempt(board, reserved, 'view', 'root'), 'expert-secret-session');
    planExecution(board, active.id).active!.nativeJob = nativeJob;
    board.tickets.push({ id: 'notes', name: 'Notes', title: 'Search notes', brief: 'Record only', depends: [],
      executionIds: [active.id], recordStatus: 'cancelled', recordRev: 1, recordBy: 'SearchLead' });
    applyTodo(board, todoOwner(board, { actorSid: lease.session }), { op: 'init', list: [{ phase: 'Search', items: ['Read the report'] }] });
    return active;
  }, lease);
  jobs.push(
    { type: 'task', status: 'running', agentId: 'UnrelatedMember', ...nativeJob },
    { type: 'task', status: 'failed', agentId: attempt.member, id: nativeJob.id, generation: 1 },
    { type: 'task', status: 'running', agentId: attempt.member, ...nativeJob, latestDetails: { progress: [
      { id: 'UnrelatedMember', currentTool: 'read', toolCount: 100 },
      { id: attempt.member, currentTool: 'bash', toolCount: 2, currentToolArgs: 'private-command' },
    ] } },
  );
  const watch = coordinatorMonitor(store, lease, () => {}, 1000, 10, () => jobs);
  watch(store.view(), 1010);
  const running = await main(inspect);
  expect(running).toMatchObject({
    report: { ompTasks: [{ member: attempt.member, executionId: attempt.id, attemptId: attempt.attemptId, status: 'running', currentTool: 'bash', toolCount: 2 }] },
    totalPlans: 1, plans: [{ member: 'SearchLead', revision: 1, historical: false, steps: { pending: 1 } }],
    executions: [{ status: 'running', activeState: 'active', activeAttempt: attempt.attemptId }],
    tickets: [{ executionIds: [attempt.id], recordStatus: 'cancelled', recordRev: 1 }],
  });
  expect(JSON.stringify(running)).not.toMatch(/UnrelatedMember|expert-secret-session|private-command|"status":"failed"/);
  jobs[2] = { type: 'task', status: 'completed', agentId: attempt.member, ...nativeJob };
  expect(await main(inspect)).toMatchObject({
    report: { ompTasks: [{ attemptId: attempt.attemptId, status: 'running' }] },
    ompTasks: [{ attemptId: attempt.attemptId, status: 'completed' }],
  });
  const finishedJob = await coordinator(report);
  expect(finishedJob).toMatchObject({ report: { id: 2, ompTasks: [{ attemptId: attempt.attemptId, status: 'completed' }] } });
  const secondInspection = { ...inspect, reportId: 2 };
  expect(await main(secondInspection)).toMatchObject({ executions: [{ status: 'running', activeAttempt: attempt.attemptId }] });
  store.mutate(board => closeAttempt(board, attempt, 'submit', 'Search cause located.', ['Reset omitted on empty input']), lease);
  const settled = await main(secondInspection);
  expect(settled).toMatchObject({
    plans: [{ revision: 1, steps: { pending: 1 } }],
    executions: [{ status: 'done', attempt: attempt.attemptId, attemptState: 'sealed', outcome: 'submit',
      evidence: ['Reset omitted on empty input'] }],
    tickets: [{ recordStatus: 'cancelled', recordRev: 1 }],
  });
});

test('supervision separates stale authorization from current requirements and OMP job activity', async () => {
  const jobs: NativeTaskRow[] = [];
  using f = fixture(() => jobs);
  const { store, lease, main, coordinator, inputs: { inspect } } = f;
  const nativeJob = { id: 'running-task', generation: 1 };
  const active = store.mutate(board => {
    board.workspace!.head = 'head';
    board.goalPlan = { text: 'Research the behavior', revision: 1,
      conditions: [{ id: 'input', text: 'Check cached data', revision: 1 }] };
    const claim = beginExecution(board, { name: 'Lookup', parentSid: lease.session });
    const attempt = bindAttempt(board, startAttempt(board, claim, 'view', 'root'), 'expert');
    planExecution(board, attempt.id).active!.nativeJob = nativeJob;
    return attempt;
  }, lease);
  jobs.push({ type: 'task', status: 'running', agentId: active.member, ...nativeJob });
  await coordinator(report);
  const notices: number[] = [];
  const monitor = coordinatorMonitor(store, lease, id => notices.push(id), 1000, 5000, () => jobs);
  store.mutate(board => {
    board.goalPlan = { text: 'Implement the fix', revision: 2, intentRevision: 2,
      conditions: [{ id: 'input', text: 'Check fresh data', revision: 2 }] };
    revokeChangedGoalInputs(board, 2);
  }, lease);
  monitor(store.view(), 1001);
  const data = await main(inspect);
  expect(data).toMatchObject({ goal: 'Implement the fix', goalRevision: 2,
    goalConditions: [{ id: 'input', text: 'Check fresh data', revision: 2 }],
    report: { goalRevision: 1, ompTasks: [{ status: 'running' }] },
    ompTasks: [{ status: 'running', stale: true }],
    executions: [{ status: 'stale', activeState: 'active', goalRevision: 1, conditionRevisions: { input: 1 } }],
  });
  expect(JSON.stringify(data)).not.toContain('Check cached data');
  expect(notices).toEqual([2]);

  store.mutate(board => {
    closeAttempt(board, active, 'interrupt');
    const claim = beginExecution(board, { name: 'Lookup', parentSid: lease.session });
    const replacement = bindAttempt(board, startAttempt(board, claim, 'view', 'root'), 'replacement');
    closeAttempt(board, replacement, 'submit', 'Verified the revised fix', ['Ran the fresh data check']);
  }, lease);
  monitor(store.view(), 1002);
  expect(notices).toEqual([2, 3]);
  const settled = await main({ ...inspect, reportId: 3 });
  expect(settled).toMatchObject({
    report: { reason: 'milestone', summary: 'No open expert attempts. No recorded execution blockers.' },
    executions: [{ status: 'stale', attemptState: 'interrupted' }, { status: 'done', outcome: 'submit' }],
  });
});

test('bounded reports retain long-running OMP activity and disclose omitted jobs', async () => {
  const jobs: NativeTaskRow[] = [];
  using f = fixture(() => jobs);
  const { store, lease, main, coordinator, inputs: { inspect } } = f;
  store.mutate(board => {
    board.workspace!.head = 'head';
    for (const suffix of 'ABCDEFGHIJKLMN') {
      const reserved = beginExecution(board, { name: `Inspect${suffix}`, parentSid: lease.session });
      const attempt = bindAttempt(board, startAttempt(board, reserved, 'view', 'root'), `session-${suffix}`);
      const nativeJob = { id: `native-${suffix}`, generation: 1 };
      planExecution(board, attempt.id).active!.nativeJob = nativeJob;
      const running = suffix === 'A';
      if (!running) closeAttempt(board, attempt, 'submit', 'Search cause located.', ['Reset omitted on empty input']);
      jobs.push({ type: 'task', status: running ? 'running' : 'completed', agentId: attempt.member, ...nativeJob });
    }
  }, lease);
  await coordinator({ action: 'report', ...claim });
  const activity = {
    ompTasks: [expect.objectContaining({ member: 'SearchLead.InspectA', status: 'running' }),
      ...Array.from({ length: 11 }, () => expect.objectContaining({ status: 'completed' }))],
    ompTasksOmitted: 2,
  };
  expect(await main(inspect)).toMatchObject({ report: activity, ...activity });
});

test('late advice appends only to its exact report, stays separate from user instructions, and wakes the coordinator once', async () => {
  using f = fixture();
  const { coordinator, main, outsider, lease, store, inputs: { adjust, confirm, inspect } } = f;
  const notices: number[] = [];
  const watch = coordinatorMonitor(store, lease, id => notices.push(id));
  await expect(main(report)).rejects.toThrow(/coordinator/);
  await expect(coordinator({ ...report, evidence: [] })).rejects.toThrow();
  await expect(coordinator({ ...report, action: 'resolve', reportId: 1 })).rejects.toThrow();
  await coordinator(report);
  await expect(outsider(inspect)).rejects.toThrow(/Main/);
  await expect(outsider(adjust)).rejects.toThrow(/Main/);
  await expect(coordinator(adjust)).rejects.toThrow(/Main/);
  await expect(main({ ...adjust, reportId: 404 })).rejects.toThrow(/that ID/);
  await main(confirm);
  await coordinator({ ...report, summary: 'Continued without approval' });
  await main({ ...inspect, reportId: 2 });
  const saved = await main(adjust);
  expect(await main(adjust)).toEqual(saved);
  watch(store.view());
  watch(store.view());
  expect(notices).toEqual([1]);
  expect(await main(inspect)).toMatchObject({
    report: { id: 1, coordinator: 'SearchLead', summary: claim.summary, feedback: [
      { source: 'main', decision: 'confirm', summary: confirm.summary },
      { source: 'main', decision: 'adjust', summary: adjust.summary },
    ] },
    totalTickets: 0, totalExecutions: 0, handoffs: [],
  });
  expect(store.view().supervision?.current).toMatchObject({ id: 2, summary: 'Continued without approval' });
  expect(store.view().supervision?.current?.feedback).toBeUndefined();
  expect(store.view().control?.feedback).toBeUndefined();
  expect(store.view().delivery).toBeUndefined();
});

test('old report IDs keep their original author and remain readable after run replacement', async () => {
  using f = fixture();
  const { root, store, lease, main, coordinator, inputs: { adjust, confirm, inspect } } = f;
  for (let i = 1; i <= 8; i++) await coordinator({ ...report, summary: `Update ${i}` });
  await main(adjust);
  store.releaseCoordinator(lease);
  await expect(main(confirm)).rejects.toThrow(/current open coordinator run/);
  await expect(coordinator(report)).rejects.toThrow(/current open coordinator run/);
  expect(await main(inspect)).toMatchObject({
    report: { id: 1, epoch: lease.runEpoch, coordinator: 'SearchLead', summary: 'Update 1' },
  });
  const next = store.claimCoordinator('next-owner');
  store.mutate(board => { board.workspace!.coordinatorMember = 'SearchRecovery'; }, next);
  const reopened = openWorkspaceStore(root, 'local');
  try {
    const read = f.tools('main', undefined, reopened);
    await expect(read(confirm)).rejects.toThrow(/earlier coordinator runs are read-only/);
    const notices: number[] = [];
    const watch = coordinatorMonitor(store, next, id => notices.push(id));
    watch(store.view());
    expect(notices).toEqual([]);
    expect(await f.tools('next-owner', next)(report)).toMatchObject({ report: { id: 9, epoch: next.runEpoch, coordinator: 'SearchRecovery' } });
    expect(await read(inspect)).toMatchObject({ report: { id: 1, coordinator: 'SearchLead', feedback: [{ decision: 'adjust' }] } });
    await expect(coordinator(report)).rejects.toThrow();
  } finally { reopened.close(); }
});

test('a delayed Main request cannot attach to a reused report number in the next goal', async () => {
  using f = fixture();
  const { root, store, lease, coordinator } = f;
  let projection = f.mainStore;
  const main = toolRunner(pi => registerSupervision(pi, () => ({ store: projection, sid: 'main' })));
  const old = { ...adjust, goalId: lease.goalId };
  expect(await coordinator(report)).toMatchObject({ goalId: old.goalId, report: { id: old.reportId } });
  await main(old);
  store.mutate(board => { board.closed = true; }, lease);
  store.releaseCoordinator(lease);

  store.start('Review the reporting results');
  const next = store.claimCoordinator('next-owner');
  store.mutate(board => { board.hostMainSid = 'main'; board.workspace!.coordinatorMember = 'ReportLead'; }, next);
  const nextStore = openWorkspaceStore(root, 'local');
  try {
    projection = nextStore;
    const second = { ...report, summary: 'Second goal report' };
    expect(await f.tools('next-owner', next)(second)).toMatchObject({ goalId: next.goalId, report: { id: old.reportId } });
    await expect(main(old)).rejects.toThrow(/different workspace goal/);
    await expect(main({ ...inspect, goalId: old.goalId })).rejects.toThrow(/different workspace goal/);
    expect(nextStore.view().supervision?.current?.feedback).toBeUndefined();
    const targeted = { ...confirm, goalId: next.goalId };
    expect(await main(targeted)).toMatchObject({
      goalId: next.goalId, report: { id: old.reportId, summary: second.summary, feedback: [{ decision: 'confirm' }] },
    });
  } finally { nextStore.close(); }
});

test('user stop blocks production without manufacturing a final report', () => {
  using f = fixture();
  const { store, lease, mainStore } = f;
  store.mutate(board => { board.workspace!.head = 'head'; }, lease);
  submitUserFeedback(mainStore, 'main', 'Stop work', 'stop');
  expect(() => store.mutate(board => beginExecution(board, { name: 'LateTask', parentSid: lease.session }), lease)).toThrow(/paused/i);
  store.mutate(confirmControlStopped, lease);
  store.releaseCoordinator(lease);
  expect(mainStore.view().control?.mode).toBe('stopped');
  expect(mainStore.view().supervision).toBeUndefined();
});

test('Main inspects only coordinator-reported Git facts, separately from current goal status', async () => {
  using f = fixture();
  const { main, coordinator, store, lease, inputs: { inspect } } = f;
  const unknownCommit = 'a'.repeat(40);
  await expect(coordinator({ ...report, git: { state: 'committed' } })).rejects.toThrow();
  await expect(coordinator({ ...report, git: { state: 'committed', commit: 'short' } })).rejects.toThrow();
  await expect(coordinator({ ...report, git: { state: 'blocked', commit: unknownCommit } })).rejects.toThrow();
  await expect(main({ ...report, git: { state: 'no_change' } })).rejects.toThrow(/coordinator/);
  expect(store.view().supervision).toBeUndefined();

  store.mutate(board => {
    board.goalPlan = { text: board.goal, revision: 1, conditions: [] };
    board.goalCompletions = [{ revision: 1, completedAt: Date.now() }];
  }, lease);
  const reported = { state: 'committed', commit: unknownCommit };
  const outcome = await coordinator({ ...report, git: reported });
  expect(outcome).toMatchObject({ report: { id: 1, git: reported, goalRevision: 1 } });
  // This fixture is not a repository; inspection must not try to verify the claim in Git.
  expect(await main(inspect)).toMatchObject({ report: { id: 1, git: reported }, completion: { revision: 1 }, closed: false });
  await coordinator(report);
  expect(latestGitReport(store.view())).toMatchObject({ id: 1, git: reported });
  expect(store.view().delivery).toBeUndefined();
  await coordinator({ ...report, git: { state: 'blocked' } });
  expect(latestGitReport(store.view())).toMatchObject({ id: 3, git: { state: 'blocked' } });
});
