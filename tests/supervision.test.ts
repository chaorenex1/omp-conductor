import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from '@oh-my-pi/pi-coding-agent';
import * as zod from '@oh-my-pi/omptype/zod';
import { persistExecutionReport } from '../src/storage/execution-reports.ts';
import { listTeams, openNamedTeam, openWorkspaceStore, type WorkspaceLease } from '../src/storage/workspace-store.ts';
import { epochRecoveryStatus, publicRecoveryStatus } from '../src/storage/epoch-recovery.ts';
import { registerProjectTool } from '../src/tools/project.ts';
import { registerPlanTools } from '../src/tools/plan-tools.ts';
import { registerSupervision } from '../src/tools/supervise.ts';
import { coordinatorMonitor } from '../src/supervision/monitor.ts';
import { latestGitReport, type NativeTaskRow } from '../src/supervision/reports.ts';
import { bindAttempt, closeAttempt, createPlanGroup, planExecution, startAttempt } from '../src/planning/plan.ts';
import { applyTodo, todoOwner } from '../src/planning/team-todo.ts';
import { confirmControlStopped } from '../src/planning/control.ts';
import { submitUserFeedback } from '../src/tools/feedback.ts';
import { ledgerTransaction, writeState } from '../src/workspace/checkpoints.ts';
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
  return async (input: unknown, callId = 'fixture') =>
    (await tool.execute(callId, tool.parameters.parse(input), undefined, undefined, {} as ExtensionContext)).details;
}
function fixture(nativeTasks?: () => readonly NativeTaskRow[]) {
  const root = mkdtempSync(join(tmpdir(), 'conductor-supervision-'));
  const store = openNamedTeam(root, 'SearchLead', 'Make clearing the search reliable', 'Improve search');
  const lease = store.claimCoordinator('owner');
  store.mutate(board => { board.hostMainSid = 'main'; board.workspace!.coordinatorMember = 'SearchLead'; }, lease);
  const mainStore = openWorkspaceStore(root, lease.goalId);
  function tools(sid: string, lease?: WorkspaceLease, projection = lease ? store : mainStore) {
    return toolRunner(pi => registerSupervision(pi, lease ? 'coordinator' : 'main', () => ({ store: projection, sid, lease }), nativeTasks));
  }
  const teamName = 'SearchLead';
  const inputs = { inspect: { ...inspect, teamName }, adjust: { ...adjust, teamName }, confirm: { ...confirm, teamName } };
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
  expect(watch.nextDueAt(initial)).toBe(start + 180000);
  watch(initial, start + 179999);
  expect(store.view().supervision).toBeUndefined();
  watch(initial, start + 180000);
  watch(initial, start + 180000);
  expect(mainStore.view().supervision?.current).toMatchObject({ id: 1, reason: 'interval', coordinator: 'SearchLead' });
  expect(watch.nextDueAt(initial)).toBe(start + 360000);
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
  expect(watch.nextDueAt(store.view())).toBe(start + 360002);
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
  expect(watch.nextDueAt(store.view())).toBe(start + 540003);
  store.releaseCoordinator(lease);
  expect(watch.nextDueAt(store.view())).toBeUndefined();
});

test('supervision labels an oversized handoff as a preview without presenting its full evidence', async () => {
  using f = fixture();
  const { store, lease, main, inputs: { inspect } } = f;
  const watch = coordinatorMonitor(store, lease, () => {});
  const preview = ['Browser unavailable', 'Offline environment'];
  const omitted = 'Original third evidence entry: ' + '汉字😀'.repeat(2_000);
  store.mutate((board, db) => {
    board.workspace!.head = 'head';
    const reserved = beginExecution(board, { name: 'Search', parentSid: lease.session });
    const attempt = bindAttempt(board, startAttempt(board, reserved, 'view', 'root'), 'blocked-expert');
    const execution = closeAttempt(board, attempt, 'blocked', 'Cannot run browser offline', [...preview, omitted]);
    persistExecutionReport(db, board, execution, execution.history.at(-1)!);
  }, lease);
  watch(store.view());
  const result = await main(inspect);
  expect(result).toMatchObject({
    report: { reason: 'blocker', evidence: expect.arrayContaining(['Search: Handoff report preview: Cannot run browser offline']) },
    executions: [expect.objectContaining({ outcome: 'blocked', evidencePreview: preview })],
  });
  expect(result).not.toMatchObject({ executions: [expect.objectContaining({ evidence: preview })] });
  expect(JSON.stringify(result)).not.toContain('Original third evidence entry');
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
  const { root, store, lease, main, mainStore, coordinator, inputs: { inspect } } = f;
  const project = toolRunner(pi => registerProjectTool(pi, () => ({ root, store, lease })));
  const nativeJob = { id: 'running-task', generation: 1 };
  expect(await project({ action: 'create', text: store.view().goal, source: 'startup',
    conditions: [{ id: 'input', text: 'Check cached data' }] }, 'startup')).toMatchObject({ state: 'accepted' });
  const active = store.mutate(board => {
    board.workspace!.head = 'head';
    const claim = beginExecution(board, { name: 'Lookup', parentSid: lease.session });
    const attempt = bindAttempt(board, startAttempt(board, claim, 'view', 'root'), 'expert');
    planExecution(board, attempt.id).active!.nativeJob = nativeJob;
    return attempt;
  }, lease);
  jobs.push({ type: 'task', status: 'running', agentId: active.member, ...nativeJob });
  await coordinator(report);
  const notices: number[] = [];
  const monitor = coordinatorMonitor(store, lease, id => notices.push(id), 1000, 5000, () => jobs);
  const { feedbackId } = submitUserFeedback(mainStore, 'main', 'Implement the fix and check fresh data.');
  expect(await project({ action: 'update', revision: 1, text: 'Implement the fix', source: `feedback:${feedbackId}`,
    conditions: [{ id: 'input', text: 'Check fresh data' }] }, 'direction')).toMatchObject({ state: 'accepted' });
  monitor(store.view(), 1001);
  const data = await main(inspect);
  expect(data).toMatchObject({ goal: 'Implement the fix', goalRevision: 2,
    goalSource: { kind: 'feedback', feedbackId }, reportGoalSource: { kind: 'startup' },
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
    executions: [{ executionId: active.id, name: 'Lookup', status: 'done', outcome: 'submit', goalRevision: 2 }],
    ompTasks: [{ executionId: active.id, attemptId: active.attemptId, stale: true }],
  });
});

test('preparation diagnostics trigger supervision without a goal revision or execution attempt', async () => {
  using f = fixture();
  const { store, lease, main, inputs: { inspect } } = f;
  const start = Date.now();
  const notices: number[] = [];
  const watch = coordinatorMonitor(store, lease, id => notices.push(id), start, 60_000);
  const goalRevision = store.view().workspace!.goalRev;
  store.editPreparations(lease, rows => rows.push({
    id: 'before-admission', goalId: lease.goalId, runEpoch: lease.runEpoch, parentSid: lease.session, ownerId: 'SearchLead',
    callId: 'original-task', member: 'SearchLead.Peer', itemIndex: 0, name: 'Peer', role: 'expert', group: 'Search',
    phase: 'preparing', stage: 'restore:opening', requestedAt: start, progressAt: start,
    native: { id: 'native-peer', ownerId: 'SearchLead', generation: 2, status: 'running' },
    outstanding: ['native-job', 'waiter', 'group-restore'],
  }));
  watch(store.view(), start + 4999);
  expect(store.view().supervision).toBeUndefined();
  store.editPreparations(lease, ([job]) => {
    job!.waitMs = 30_000;
    job!.blocker = { kind: 'timeout', reason: 'Restore has not advanced.', next: 'Inspect the original native job.', at: start + 30_000 };
  });
  watch(store.view(), start + 30_000);
  watch(store.view(), start + 30_001);
  expect(notices).toEqual([1]);
  expect(store.view().workspace!.goalRev).toBe(goalRevision);
  const waiting = await main(inspect);
  expect(waiting).toMatchObject({
    totalExecutions: 0, executions: [], changedSinceReport: false,
    report: { reason: 'blocker', next: 'Inspect the original native job.',
      evidence: expect.arrayContaining(['Peer: Restore has not advanced.']),
      jobActivity: { counts: { preparing: 1, admitted: 0 }, items: [{ phase: 'preparing', waitMs: 30_000 }] } },
    jobActivity: { counts: { preparing: 1, admitted: 0 }, items: [{ native: { id: 'native-peer', generation: 2 } }] },
  });
  expect(JSON.stringify(waiting)).not.toContain('No recorded execution blockers.');
  store.editPreparations(lease, ([job]) => {
    job!.phase = 'cleaning';
    job!.stage = 'draining';
    job!.cancelRequestedAt = start + 30_001;
    job!.outstanding = ['native-job', 'group-restore'];
  });
  watch(store.view(), start + 30_001);
  expect(store.view().supervision?.current?.next).toBe('Wait for the exact native job to confirm its terminal result.');
  store.editPreparations(lease, ([job]) => {
    job!.native = { ...job!.native!, status: 'cancelled', endTime: start + 30_002 };
    job!.outstanding = ['group-restore'];
  });
  watch(store.view(), start + 30_002);
  expect(notices).toEqual([1, 2, 3]);
  expect(await main(inspect)).toMatchObject({
    totalExecutions: 0, changedSinceReport: true, report: { jobActivity: { items: [{ phase: 'preparing' }] } },
    jobActivity: { counts: { cleaning: 1, admitted: 0 }, blockers: [],
      items: [{ phase: 'cleaning', outstanding: ['group-restore'] }] },
  });
  expect(store.view().supervision?.current?.next).toBe('Wait for the remaining resources to drain.');
  store.editPreparations(lease, ([job]) => {
    job!.phase = 'settled';
    job!.stage = 'settled';
    job!.settledAt = start + 30_003;
    job!.outstanding = [];
  });
  watch(store.view(), start + 30_003);
  expect(store.view().supervision?.current).toMatchObject({ id: 4, jobActivity: {
    counts: { preparing: 0, admitted: 0, cancelPending: 0, cleaning: 0 }, blockers: [], items: [{ phase: 'settled' }],
  } });
});

test('the read-only recovery view counts attached restore waiters rather than all preparing jobs', () => {
  using f = fixture();
  const { store, lease, mainStore } = f;
  const now = Date.now();
  store.mutate(board => {
    board.workspace!.head = 'head';
    createPlanGroup(board, 'Search');
    createPlanGroup(board, 'Other');
  }, lease);
  const read = () => publicRecoveryStatus(epochRecoveryStatus(mainStore));
  expect(read().branches.find(branch => branch.groupId === 'Search')?.resources.restoreWaiters).toBeNull();
  store.editPreparations(lease, rows => {
    for (const [index, group, stage] of [
      [1, 'Search', 'restore:opening'], [2, 'Search', 'restore:opening'], [3, 'Search', 'provider-startup'], [4, 'Other', 'restore:opening'],
    ] as const) {
      rows.push({
        id: `prepare-${index}`, goalId: lease.goalId, runEpoch: lease.runEpoch, parentSid: lease.session, ownerId: 'SearchLead',
        callId: `call-${index}`, member: `SearchLead.Peer${index}`, name: `Peer${index}`, group, itemIndex: 0, role: 'expert',
        phase: 'preparing', stage, requestedAt: now, progressAt: now,
        outstanding: stage === 'provider-startup' ? ['provider-startup'] : ['group-restore', 'waiter'],
      });
    }
  });
  const waiters = () => read().branches.map(branch => [branch.groupId, branch.resources.restoreWaiters]);
  expect(waiters()).toEqual(expect.arrayContaining([['Search', 2], ['Other', 1]]));
  store.editPreparations(lease, ([job]) => {
    job!.cancelRequestedAt = now + 1;
    job!.phase = 'cleaning';
    job!.stage = 'draining';
    job!.outstanding = ['group-restore'];
  });
  expect(waiters()).toEqual(expect.arrayContaining([['Search', 1], ['Other', 1]]));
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
  await expect(main(report)).rejects.toThrow(/action/);
  await expect(coordinator({ ...report, evidence: [] })).rejects.toThrow();
  await expect(coordinator({ ...report, action: 'resolve', reportId: 1 })).rejects.toThrow();
  await coordinator(report);
  expect(await outsider(inspect)).toMatchObject({ owned: false, liveJobEvidence: 'unverified', report: { summary: claim.summary } });
  await expect(outsider(adjust)).rejects.toThrow(/Main/);
  await expect(coordinator(adjust)).rejects.toThrow(/action/);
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
  const reopened = openWorkspaceStore(root, lease.goalId);
  try {
    const read = f.tools('main', undefined, reopened);
    await expect(read(confirm)).rejects.toThrow(/earlier coordinator runs are read-only/);
    const notices: number[] = [];
    const watch = coordinatorMonitor(store, next, id => notices.push(id));
    watch(store.view());
    expect(notices).toEqual([]);
    expect(await f.tools('next-owner', next)(report)).toMatchObject({ report: { id: 9, epoch: next.runEpoch, coordinator: 'SearchRecovery' } });
    expect(await main(inspect)).toMatchObject({ changedSinceReport: true,
      report: { id: 1, coordinator: 'SearchLead', feedback: [{ decision: 'adjust' }] } });
    store.mutate(board => { board.hostMainSid = 'rebound-main'; }, next);
    expect(await main(inspect)).toMatchObject({ owned: false, liveJobEvidence: 'unverified',
      report: { id: 1, coordinator: 'SearchLead' } });
    await expect(read(confirm)).rejects.toThrow(/current Main/);
    expect(await f.tools('rebound-main', undefined, f.mainStore)(inspect)).toMatchObject({ changedSinceReport: true,
      report: { id: 1, coordinator: 'SearchLead' } });
    await expect(coordinator(report)).rejects.toThrow();
  } finally { reopened.close(); }
});

test('supervision feedback targets the exact team and report even when two active teams reuse report IDs', async () => {
  using f = fixture();
  const { root, lease, coordinator } = f;
  const nextStore = openNamedTeam(root, 'ReportLead', 'Review the reporting results', 'Improve search');
  try {
    const next = nextStore.claimCoordinator('next-owner', board => {
      board.hostMainSid = 'main';
      board.workspace!.coordinatorMember = 'ReportLead';
    });
    const byTeam = new Map([['SearchLead', f.mainStore], ['ReportLead', nextStore]]);
    const main = toolRunner(pi => registerSupervision(pi, 'main', (_ctx, _action, teamName) => ({ store: byTeam.get(teamName!)!, sid: 'main' })));
    const old = { ...adjust, teamName: 'SearchLead' };
    expect(await coordinator(report)).toMatchObject({ teamName: old.teamName, teamId: lease.goalId, report: { id: old.reportId } });
    const second = { ...report, summary: 'Second team report' };
    expect(await f.tools('next-owner', next, nextStore)(second)).toMatchObject({ teamId: next.goalId, report: { id: old.reportId } });
    await main(old);
    expect(nextStore.view().supervision?.current?.feedback).toBeUndefined();
    expect(await main({ ...confirm, teamName: 'ReportLead' })).toMatchObject({
      teamId: next.goalId, report: { id: old.reportId, summary: second.summary, feedback: [{ decision: 'confirm' }] },
    });

    const misrouted = f.tools('main', undefined, nextStore);
    await expect(misrouted(old)).rejects.toThrow(/different team/);
    await expect(misrouted({ ...inspect, teamName: 'SearchLead' })).rejects.toThrow(/different team/);
    expect(nextStore.view().supervision?.current?.feedback).toHaveLength(1);
  } finally { nextStore.close(); }
});

test('Main sees named teams, launch failure and conflict scopes without loading conflict file bodies', async () => {
  using f = fixture();
  const { store, root, lease } = f;
  const second = openNamedTeam(root, 'ReviewLead', 'Review search', 'Improve search');
  try {
    const otherTeamId = second.view().workspace!.goalId;
    const conflict = { scope: 'draft', kind: 'overlap', path: 'search.ts', paths: ['search.ts'], reason: 'Overlapping edits',
      base: null, ours: null, theirs: null } as const;
    store.mutate((board, db) => {
      const ws = board.workspace!;
      ws.head = 'main';
      ws.coordinatorLaunch = { id: 'private-launch-token', runEpoch: ws.runEpoch, parent: 'Main', member: 'Main.SearchLead',
        callId: 'native-request', itemIndex: 0, phase: 'cleaning', failure: 'Provider unavailable' };
      createPlanGroup(board, 'Search', {});
      const tx = ledgerTransaction(board, db, 'Search');
      tx.state.branchConflict = { base: 'base', source: 'source', main: 'main', conflicts: [{ ...conflict, paths: ['search.ts'] }] };
      writeState(tx);
      db.exec(`CREATE TABLE workspace_branch_operations (
        goal_id TEXT, group_id TEXT, kind TEXT, op_key TEXT, input TEXT, result TEXT, accepted_range TEXT
      )`);
      db.run('INSERT INTO workspace_branch_operations VALUES (?,?,?,?,?,?,?)', [
        lease.goalId, 'Search', 'push', 'push-key', '', JSON.stringify({ state: 'conflict', head: 'main', paths: ['search.ts'],
          conflicts: [{ ...conflict, content: { ours: { path: 'search.ts', object: 'object', size: 12, text: 'private body' } } }] }), null,
      ]);
    }, lease);
    await f.coordinator(report);
    let actorSid = 'main';
    let observations = 0;
    const tools = new Map<string, ToolDefinition<zod.ZodLikeSchema<unknown>>>();
    const pi = { zod, registerTool(item: ToolDefinition<zod.ZodLikeSchema<unknown>>) { tools.set(item.name, item); } } as unknown as ExtensionAPI;
    registerPlanTools(pi, {
      store: (_ctx, teamId) => teamId === otherTeamId ? second : f.mainStore,
      teams: () => listTeams(root), authorize: () => ({ actorSid }), authorizeTodo: () => ({ actorSid }),
      nativeTasks() { observations++; return []; }, reportIssueAvailable: () => false,
    }, 'main');
    const ctx = { agent: { kind: 'main', depth: 0 } } as ExtensionContext;
    async function call(name: string, input: unknown) {
      const tool = tools.get(name)!;
      return (await tool.execute('board-fixture', tool.parameters.parse(input), undefined, undefined, ctx)).details;
    }
    const aggregate = await call('board', {});
    expect(aggregate).toMatchObject({ projectGoal: 'Improve search', teams: expect.arrayContaining([
      expect.objectContaining({ teamId: lease.goalId, teamName: 'SearchLead', teamTask: 'Make clearing the search reliable',
        coordinatorLaunch: { phase: 'cleaning', failure: 'Provider unavailable' }, branchConflicts: [expect.objectContaining({ path: 'search.ts' })] }),
      expect.objectContaining({ teamId: otherTeamId, teamName: 'ReviewLead', branchConflicts: [] }),
    ]) });
    expect(JSON.stringify(aggregate)).not.toMatch(/private body|private-launch-token/);
    expect(await call('board', { teamName: 'SearchLead' })).toMatchObject({ owned: true, liveJobEvidence: 'observed', ompTasks: [] });
    expect(observations).toBe(1);
    actorSid = 'another-main';
    expect(await call('board', { teamName: 'SearchLead' })).toMatchObject({
      owned: false, liveJobEvidence: 'unverified', ompTasks: undefined, supervision: { current: { summary: claim.summary } },
      branchConflicts: [expect.objectContaining({ path: 'search.ts' })],
    });
    expect(await call('board', {})).toMatchObject({ teams: expect.arrayContaining([
      expect.objectContaining({ teamId: lease.goalId, owned: false, progress: expect.objectContaining({ summary: claim.summary }) }),
    ]) });
    expect(await call('board_query', { action: 'diagnostics', teamName: 'SearchLead' })).toMatchObject({
      state: 'local_diagnostics', owner: 'unknown', liveJobEvidence: 'unverified',
    });
    expect(observations).toBe(1);
    expect(await call('board_query', { action: 'conflicts', teamName: 'SearchLead', groupId: 'Search', key: 'push-key' })).toMatchObject({
      operation: { conflicts: [{ content: { ours: { text: 'private body' } } }] },
    });
    await expect(call('board_query', { action: 'conflicts', groupId: 'Search', key: 'push-key' })).rejects.toThrow(/teamName/);
    await expect(call('board_query', { action: 'conflicts', teamName: 'missing', groupId: 'Search', key: 'push-key' })).rejects.toThrow(/No team named/);
  } finally { second.close(); }
});

test('user stop blocks production without manufacturing a final report', () => {
  using f = fixture();
  const { store, lease, mainStore } = f;
  store.mutate(board => { board.workspace!.head = 'head'; }, lease);
  submitUserFeedback(mainStore, 'main', 'Stop work', 'stop');
  expect(() => store.mutate(board => beginExecution(board, { name: 'LateTask', parentSid: lease.session }), lease)).toThrow(/not accepting native tasks/i);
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
  await expect(main({ ...report, git: { state: 'no_change' } })).rejects.toThrow(/action.*report/);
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
