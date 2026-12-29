import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { currentExpertAttempt } from '../src/host/peer.ts';
import { applyGoalDirection, confirmControlStopped, feedbackProgressSnapshot, feedbackStatus, receiveFeedback,
  reportFeedback, revokeChangedGoalInputs } from '../src/planning/control.ts';
import type { Board } from '../src/planning/model.ts';
import { beginNativeAttempt, bindAttempt, closeAttempt, executionStatus, planExecution, requireActiveAttempt, startAttempt } from '../src/planning/plan.ts';
import { openNamedTeam, openWorkspaceStore } from '../src/storage/workspace-store.ts';
import { deliverFeedbackProgress, feedbackArguments, submitUserFeedback } from '../src/tools/feedback.ts';

const coordinator = 'coordinator';

function fixture() {
  const board: Board = { goal: 'Deliver pagination', tickets: [], decisions: [], paused: false, closed: false,
    workspace: { protocol: 1, goalId: 'goal', root: 'project', rootIdentity: 'project-id',
      head: 'base', baselineId: 'base', runEpoch: 2, goalRev: 0, coordinatorMember: 'Lead', coordinator: { session: coordinator, pid: process.pid } } };
  const reserve = (name: string) => beginNativeAttempt(board, { name, parentSid: coordinator, parentMember: 'Lead', role: 'task',
    callId: `call-${name}`, spawnKey: `spawn-${name}` });
  const start = (name: string) => bindAttempt(board, startAttempt(board, reserve(name), 'workspace', 'workspace-id'), `sid-${name}`);
  return { board, reserve, start };
}

test('a changed direction is retained verbatim and does not impose a retired decision gate on file work', () => {
  const { board, start } = fixture();
  const producer = start('Writer');
  const text = '  Keep the index unchanged.\nReview the other variant.  ';
  receiveFeedback(board, { text });
  board.control!.alternatives.push({ id: 'retired', groups: [producer.group, 'other'], head: 'base', criteria: ['Compare'],
    choice: { groupId: 'other', reason: 'Historical choice', evidence: ['review'] } });
  expect(requireActiveAttempt(board, producer, 'sid-Writer', true).attemptId).toBe(producer.attemptId);
  expect(feedbackStatus(board)[0]).toMatchObject({ text, executed: false, replied: false });
});

test('scoped revocation rejects a stale handoff without affecting other attempts or restoring old authority', () => {
  const { board, start } = fixture();
  const shared = { id: 'common', text: 'Use the current fixture', revision: 1 };
  board.goalPlan = { text: board.goal, revision: 1, conditions: [shared] };
  const writer = start('Writer');
  const reader = start('Reader');
  board.goalPlan = { ...board.goalPlan, revision: 2, conditions: [shared,
    { id: 'write', text: 'Verify the new write case', revision: 2, memberNames: ['Writer'] },
  ] };
  revokeChangedGoalInputs(board, 2);
  const execution = planExecution(board, writer.id);
  expect(executionStatus(execution, board)).toBe('stale');
  expect(() => closeAttempt(board, writer, 'submit', 'Old result', ['Old check'])).toThrow(/stale/i);
  expect(() => closeAttempt(board, writer, 'blocked', 'Old blocker')).toThrow(/stale/i);
  expect(execution.active?.attemptId).toBe(writer.attemptId);
  expect(requireActiveAttempt(board, reader, reader.sid!, true).conditionRevisions).toEqual({ common: 1 });

  board.goalPlan = { ...board.goalPlan, revision: 3, conditions: [shared] };
  revokeChangedGoalInputs(board, 3);
  expect(writer.revokedByGoalRevision).toBeUndefined();
  expect(() => currentExpertAttempt(board, writer, writer.sid!, 'Lead')).toThrow(/no longer authorized for communication/i);
  expect(currentExpertAttempt(board, reader, reader.sid!, 'Lead').attemptId).toBe(reader.attemptId);
  expect(() => requireActiveAttempt(board, writer, writer.sid!, true)).toThrow(/stale/i);
  closeAttempt(board, writer, 'interrupt');
  expect(execution.history).toMatchObject([{ state: 'interrupted', goalRevision: 1, revokedByGoalRevision: 2, conditionRevisions: { common: 1 } }]);
  expect(closeAttempt(board, reader, 'submit', 'Verified the unchanged case', ['Current fixture check']).status).toBe('done');
});

test('a pre-pin session may still drain after the common goal changes', () => {
  const { board, start } = fixture();
  const cached = start('Legacy');
  const execution = planExecution(board, cached.id);
  const stored = execution.active!;
  delete cached.goalRevision;
  delete cached.conditionRevisions;
  delete stored.goalRevision;
  delete stored.conditionRevisions;
  board.goalPlan = { text: 'Implement the revised direction', revision: 2, intentRevision: 2, conditions: [] };
  revokeChangedGoalInputs(board, 2);

  expect(executionStatus(execution, board)).toBe('running');
  expect(closeAttempt(board, cached, 'interrupt').history).toMatchObject([{ attemptId: cached.attemptId, state: 'interrupted' }]);
});

test('feedback command parsing preserves the user text after the control prefix', () => {
  const { board } = fixture();
  const first = receiveFeedback(board, feedbackArguments('  Keep the old test.  '));
  const revised = receiveFeedback(board, feedbackArguments('direction --supersedes=1 Use the new test.\nRetain the last check.  '));
  expect(first.text).toBe('  Keep the old test.  ');
  expect(revised).toMatchObject({ text: 'Use the new test.\nRetain the last check.  ', supersedes: first.feedbackId });
});

test('Main pause and stop gate new work, but resume after actual drain needs no decision action', () => {
  const { board, reserve, start } = fixture();
  const writer = start('Writer');
  const pause = receiveFeedback(board, { intent: 'pause', text: 'Pause now' });
  expect(() => reserve('Second')).toThrow(/not accepting native tasks/);
  expect(() => requireActiveAttempt(board, writer, 'sid-Writer', true)).toThrow(/not open/);
  expect(feedbackStatus(board)[0]).toMatchObject({ intent: 'pause', executed: true });
  const stop = receiveFeedback(board, { intent: 'stop', text: 'Stop instead', supersedes: pause.feedbackId });
  expect(board.control?.mode).toBe('stopping');
  const redundantPause = receiveFeedback(board, { intent: 'pause', text: 'Also keep new work paused during shutdown' });
  expect(feedbackStatus(board).find(row => row.feedbackId === redundantPause.feedbackId)?.executed).toBeTrue();
  expect(() => confirmControlStopped(board)).toThrow(/unresolved/);
  expect(() => receiveFeedback(board, { intent: 'resume', text: 'Resume too soon' })).toThrow(/settled/);
  closeAttempt(board, writer, 'interrupt', 'The native writer stopped.');
  board.publicationPending = { batchId: 'issued', state: 'applying', mainRev: 'base', sourceGroup: writer.group };
  expect(() => confirmControlStopped(board)).toThrow(/publication/);
  delete board.publicationPending;
  board.teamDeliveryPending = { id: 'team-delivery', runEpoch: 2, state: 'recovery_required' };
  expect(() => confirmControlStopped(board)).toThrow(/delivery/);
  board.teamDeliveryPending.state = 'resume';
  confirmControlStopped(board);
  expect(feedbackStatus(board)[1]).toMatchObject({ feedbackId: stop.feedbackId, intent: 'stop', executed: true });
  expect(() => reserve('Second')).toThrow(/not accepting native tasks/);
  receiveFeedback(board, { intent: 'resume', text: 'Continue the latest user request' });
  expect(start('Second').state).toBe('active');
  expect(() => requireActiveAttempt(board, writer, 'sid-Writer')).toThrow(/stale|closed/);
});

test('explicitly superseded directions cease blocking later instructions, but independent directions stay ordered', () => {
  const { board } = fixture();
  const replaced = receiveFeedback(board, { text: 'Test against cached pages' });
  const replacement = receiveFeedback(board, { text: 'Test against fresh pages instead', supersedes: replaced.feedbackId });
  const independent = receiveFeedback(board, { text: 'Do not update public names' });
  expect(() => applyGoalDirection(board, independent.feedbackId)).toThrow(/earlier user direction #2/);
  expect(() => applyGoalDirection(board, replaced.feedbackId)).toThrow(/superseded/);
  applyGoalDirection(board, replacement.feedbackId);
  applyGoalDirection(board, independent.feedbackId);
  expect(feedbackStatus(board).map(row => [row.disposition, row.executed])).toEqual([
    ['supersede', true], ['accept', true], ['accept', true],
  ]);
});

test('a direction stranded by an earlier out-of-order application can still be resolved', () => {
  const { board } = fixture();
  const earlier = receiveFeedback(board, { text: 'Keep the documented API' });
  const later = receiveFeedback(board, { text: 'Add a boundary test' });
  later.appliedRevision = ++board.control!.revision;
  applyGoalDirection(board, earlier.feedbackId);
  expect(feedbackStatus(board).map(row => row.executed)).toEqual([true, true]);
});

test('a paused team and its delayed feedback reply do not affect another live team', async () => {
  const root = mkdtempSync(join(tmpdir(), 'conductor-control-teams-'));
  const first = openNamedTeam(root, 'Pages', 'Fix pagination');
  const second = openNamedTeam(root, 'Search', 'Fix search');
  try {
    const firstLease = first.claimCoordinator(coordinator, board => { board.hostMainSid = 'Main'; });
    const secondLease = second.claimCoordinator(coordinator, board => { board.hostMainSid = 'OtherMain'; });
    const pause = submitUserFeedback(first, 'Main', 'Pause only Pages', 'pause');
    expect(() => submitUserFeedback(second, 'Main', 'Unauthorized stop', 'stop')).toThrow(/current Main/);
    const direction = submitUserFeedback(second, 'OtherMain', 'Keep working');
    expect(direction.feedbackId).toBe(pause.feedbackId);
    expect(first.view().control?.mode).toBe('paused');
    expect(second.view().control?.mode).toBe('running');

    await expect(deliverFeedbackProgress(first, firstLease, second.view(), 'Main',
      { feedbackIds: [direction.feedbackId], text: 'Acknowledged' }, async () => {
        throw new Error('The stale reply reached native delivery.');
      })).rejects.toThrow(/different team or run/);
    expect(first.view().control?.feedback[0]?.replies).toEqual([]);

    first.releaseCoordinator(firstLease);
    const stop = submitUserFeedback(first, 'Main', 'Remain stopped', 'stop');
    expect(stop.appliedRevision).toBeDefined();
    expect(first.view().control?.mode).toBe('stopped');

    const restartedMain = openWorkspaceStore(root, firstLease.goalId);
    try {
      expect(() => submitUserFeedback(restartedMain, 'RestartedMain', 'Not authenticated yet')).toThrow(/current Main/);
      const resume = submitUserFeedback(restartedMain, 'RestartedMain', 'Resume Pages', 'resume');
      expect(resume.appliedRevision).toBeDefined();
      expect(restartedMain.view().control?.mode).toBe('running');
      expect(() => submitUserFeedback(first, 'Main', 'Stale Main cannot stop the resumed team', 'stop')).toThrow(/current Main/);
      expect(second.view().control?.mode).toBe('running');
    } finally { restartedMain.close(); }
    second.releaseCoordinator(secondLease);
  } finally {
    second.close();
    first.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('progress sent while stopping cannot be retroactively credited as a reply to a drained stop', () => {
  const { board } = fixture();
  const stop = receiveFeedback(board, { intent: 'stop', text: 'Stop' });
  const draining = { feedbackIds: [stop.feedbackId], text: 'Still draining' };
  const early = feedbackProgressSnapshot(board, draining);
  confirmControlStopped(board);
  reportFeedback(board, draining, early);
  expect(feedbackStatus(board)[0]).toMatchObject({ executed: true, replied: false });
  const finished = { feedbackIds: [stop.feedbackId], text: 'Native work drained' };
  const sent = feedbackProgressSnapshot(board, finished);
  reportFeedback(board, finished, sent);
  reportFeedback(board, finished, sent);
  expect(feedbackStatus(board)[0]).toMatchObject({ executed: true, replied: true,
    replies: [{ text: draining.text, executed: false }, { text: finished.text, executed: true }] });
});
