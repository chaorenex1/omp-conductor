import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import type { Board, TicketRecord } from '../src/planning/model.ts';
import {
  beginNativeAttempt, bindAttempt, closeAttempt, createPlanGroup, currentGoalContext, executions, executionStatus, nativeAttemptGroup, pausePlanGroup, planExecution,
  requireActiveAttempt, revisePlanGroup, settlePublishedAttempt, startAttempt, type SharedAssignment,
} from '../src/planning/plan.ts';
import { preparePublication, savePublicationPlan, type PublicationPlan } from '../src/publication/publication-state.ts';
import { ntfsProtection } from '../src/publication/worktree-capabilities.ts';
import { beginExecution } from './execution-fixture.ts';

const lead = 'coordinator-session';
const parentMember = 'Main.PageLead';
const head = 'a'.repeat(64);

function fixture(mode: 'local' | 'isolated' = 'isolated'): Board {
  return { goal: 'Ship pagination', paused: false, closed: false, tickets: [], decisions: [], hostMainSid: 'main-session',
    workspace: { goalId: 'pagination', root: 'project', rootIdentity: 'device:inode', mode, protocol: 1, runEpoch: 1, goalRev: 0,
      coordinator: { session: lead, pid: process.pid }, coordinatorMember: parentMember, baselineId: head, head } };
}

const evidence = ['Pagination edge cases verified.'];

for (const mode of ['local', 'isolated'] as const) {
  test(`${mode}: native work in two groups keeps independent roots and needs no ticket`, () => {
    const board = fixture(mode);
    const backend = createPlanGroup(board, 'Backend', { memberNames: ['Builder'] });
    const frontend = createPlanGroup(board, 'Frontend', { memberNames: ['Reader'] });
    const builder = beginExecution(board, { name: 'Builder', parentSid: lead, member: `${parentMember}.Builder2` });
    const reader = beginExecution(board, { name: 'Reader', parentSid: lead });
    const boundBuilder = bindAttempt(board, startAttempt(board, builder, 'backend-root', 'backend-device'), 'builder-sid');
    const boundReader = bindAttempt(board, startAttempt(board, reader, 'frontend-root', 'frontend-device'), 'reader-sid');

    expect(backend).toMatchObject({ syncedRev: head, head, view: { cwd: 'backend-root' } });
    expect(frontend).toMatchObject({ syncedRev: head, head, view: { cwd: 'frontend-root' } });
    expect(() => requireActiveAttempt(board, boundBuilder, boundReader.sid!, true)).toThrow(/bound session/);
    closeAttempt(board, boundBuilder, 'submit', 'Verified the backend result', evidence);
    expect(planExecution(board, builder.id).history).toMatchObject([{ state: 'sealed', member: `${parentMember}.Builder2`, group: 'Backend' }]);
    expect(requireActiveAttempt(board, boundReader, 'reader-sid', true).group).toBe('Frontend');
    expect(board.tickets).toEqual([]);
  });
}

test('record edits cannot alter a same-name native execution, its writer, or its verified receipt', () => {
  const board = fixture();
  const ticket: TicketRecord = { id: 'T1', name: 'Builder', title: 'Ticket only', brief: '', depends: ['missing'],
    recordRev: 1, recordStatus: 'blocked' };
  board.tickets.push(ticket);
  const claim = beginExecution(board, { name: 'Builder', parentSid: lead });
  const attempt = bindAttempt(board, startAttempt(board, claim, 'default-root', 'default-device'), 'builder-sid');
  expect(() => planExecution(board, ticket.id)).toThrow(/unknown execution/i);

  Object.assign(ticket, { name: 'Other', recordRev: 2, recordStatus: 'completed' });
  board.tickets.pop();
  expect(requireActiveAttempt(board, attempt, 'builder-sid', true)).toEqual(attempt);
  board.sealedBatches = [{ batchId: 'result', sourceGroup: attempt.group, previousRev: head, baseRev: head, treeRef: 'tree',
    paths: [], files: [], fragments: [], attemptIds: [attempt.attemptId], checks: [], outcome: 'submit',
    producerAttemptId: attempt.attemptId, ticketId: ticket.id, ticketVersion: attempt.version, receiptKey: 'publish' }];
  expect(() => settlePublishedAttempt(board, attempt, 'Verified result', evidence, 'result')).toThrow(/this exact attempt/);
  board.sealedBatches[0]!.ticketId = attempt.id;
  const execution = settlePublishedAttempt(board, attempt, 'Verified result', evidence, 'result');
  expect(execution.history).toMatchObject([{ batchId: 'result', state: 'sealed', report: { evidence }, member: `${parentMember}.Builder` }]);
  expect(board.tickets).toEqual([]);
});

test('replayed native spawn cannot bind twice, and same-name work cannot inherit the old session', () => {
  const board = fixture();
  const input = { name: 'Writer', parentSid: lead, callId: 'native-call', spawnKey: 'native-item' };
  const claim = beginExecution(board, input);
  expect(beginExecution(board, input)).toEqual(claim);
  expect(() => beginExecution(board, { ...input, role: 'different' })).toThrow(/different execution/);
  const starting = startAttempt(board, claim, 'group-root', 'group-device');
  expect(() => startAttempt(board, claim, 'group-root', 'group-device')).toThrow(/unused native spawn/);
  closeAttempt(board, starting, 'unknown');
  expect(executionStatus(planExecution(board, claim.id))).toBe('unknown');
  expect(beginExecution(board, input)).toMatchObject({ id: claim.id, state: 'unknown' });
  expect(() => bindAttempt(board, starting, board.hostMainSid!)).toThrow(/session already used/i);
  const first = bindAttempt(board, starting, 'writer-sid');
  expect(() => bindAttempt(board, starting, 'other-sid')).toThrow(/not claimable/);
  closeAttempt(board, first, 'interrupt');
  expect(() => beginExecution(board, input)).toThrow(/retired/);

  const retry = beginExecution(board, { ...input, callId: 'new-call' });
  expect(retry.attemptId).not.toBe(first.attemptId);
  const retryStart = startAttempt(board, retry, 'group-root', 'group-device');
  expect(() => bindAttempt(board, retryStart, 'writer-sid')).toThrow(/session already used/i);
  bindAttempt(board, retryStart, 'new-writer-sid');
  expect(() => requireActiveAttempt(board, first, 'new-writer-sid', true)).toThrow(/stale|closed/);
  expect(executions(board).map(row => row.id)).toEqual([first.id, retry.id]);
});

test('native input evidence uses requested member names and prevents rebinding a different role source', () => {
  const board = fixture();
  board.goalPlan = { text: 'Implement and test pagination', revision: 3, conditions: [
    { id: 'all', text: 'Keep public names', revision: 1 },
    { id: 'writer', text: 'Use synthetic cases', revision: 3, memberNames: ['Writer'] },
    { id: 'reader', text: 'Record the public inputs', revision: 2, memberNames: ['Reader'] },
  ] };
  const roleSource = { kind: 'agent' as const, name: 'test-specialist', source: 'user', digest: 'definition-digest' };
  const input = { name: 'Writer', member: `${parentMember}.Writer2`, role: 'test-specialist', roleSource, parentSid: lead,
    parentMember, callId: 'native-call', spawnKey: 'native-item' };
  const attempt = beginNativeAttempt(board, input);
  expect(attempt).toMatchObject({ roleSource, goalRevision: 3, conditionRevisions: { all: 1, writer: 3 } });
  expect(attempt.conditionRevisions).not.toHaveProperty('reader');
  expect(() => beginNativeAttempt(board, { ...input, roleSource: { ...roleSource, digest: 'replacement' } })).toThrow(/different execution/);
  const bound = bindAttempt(board, startAttempt(board, attempt, 'group-root', 'group-device'), 'writer-sid');
  closeAttempt(board, bound, 'submit', 'Verified synthetic cases.', evidence);
  expect(planExecution(board, attempt.id).history).toMatchObject([{ goalRevision: 3, roleSource, conditionRevisions: { all: 1, writer: 3 } }]);
  const context = currentGoalContext(board);
  expect(context).toContain('Current team goal (revision 3):\nImplement and test pagination');
  expect(context).toContain('Condition writer (revision 3; members: Writer): Use synthetic cases');
  expect(context).not.toContain(board.goal);
});

test('legacy goal context reports recovery without treating malformed saved text as current instructions', () => {
  const board = fixture();
  const text = 'Do not render the broken goal';
  const saved = { text, revision: 2, conditions: [] };
  for (const [value, invalid] of [
    [null, 'text or revision'],
    [{ ...saved, revision: -1 }, 'text or revision'],
    [{ text, revision: 2 }, 'conditions'],
    [{ ...saved, constraints: 'a single string' }, 'constraints'],
    [{ ...saved, exclusions: [null] }, 'exclusions'],
    [{ ...saved, conditions: [{ id: 'input', text: 'Unverified conditional text' }] }, 'condition revisions'],
    [{ ...saved, conditions: [{ id: 'input', text: 'Unverified conditional text', revision: 1, memberNames: 'Writer' }] }, 'condition scope'],
  ] as const) {
    board.goalPlan = value as unknown as Board['goalPlan'];
    const context = currentGoalContext(board);
    expect(context).toContain(invalid);
    expect(context).toContain('/reconcile status');
    expect(context).not.toContain(text);
    expect(context).not.toContain(board.goal);
  }
});

test('untrusted parents and old epochs cannot reuse a native spawn or mounted identity', () => {
  const board = fixture();
  const input = { name: 'Reader', parentSid: lead, callId: 'native-call', spawnKey: 'native-item' };
  expect(() => beginExecution(board, { ...input, parentSid: 'foreign' })).toThrow(/current coordinator/);
  expect(() => beginExecution(board, { ...input, member: 'Unrelated.Reader' })).toThrow(/direct child/);
  expect(board.groups).toBeUndefined();
  const claim = beginExecution(board, input);
  const starting = startAttempt(board, claim, 'group-root', 'group-device');
  expect(() => bindAttempt(board, { ...starting, rootIdentity: 'wrong-device' }, 'reader-sid')).toThrow(/not claimable/);
  board.workspace!.runEpoch++;
  expect(() => beginExecution(board, input)).toThrow(/retired/);
  expect(() => bindAttempt(board, starting, 'reader-sid')).toThrow(/stale/);
});

test('only an explicit blocked handoff records the expert report', () => {
  const board = fixture();
  const first = beginExecution(board, { name: 'Writer', parentSid: lead });
  const active = bindAttempt(board, startAttempt(board, first, 'group-root', 'group-device'), 'writer-sid');
  expect(() => closeAttempt(board, active, 'blocked', ' ')).toThrow(/requires a summary/);
  const reported = closeAttempt(board, active, 'blocked', 'The fixture is missing', ['Missing baseline file']);
  expect(reported.history[0]).toMatchObject({
    state: 'interrupted', report: { outcome: 'blocked', summary: 'The fixture is missing', evidence: ['Missing baseline file'] },
  });

  const second = beginExecution(board, { name: 'Reader', parentSid: lead });
  const interrupted = closeAttempt(board, second, 'interrupt', 'Native attempt interrupted', ['Native failure detail']);
  expect(interrupted.history[0]?.report).toBeUndefined();
  expect(board.tickets).toEqual([]);
});

test('an issued publication retains the original attempt through blocked reports and shutdown until recovery settles', () => {
  using db = new Database(':memory:');
  const board = fixture();
  function start(name: string) {
    const claim = beginExecution(board, { name, parentSid: lead });
    return bindAttempt(board, startAttempt(board, claim, 'group-root', 'group-device'), `${name}-sid`);
  }
  function prepare(attempt: SharedAssignment) {
    const id = `batch-${attempt.attemptId}`;
    const plan: PublicationPlan = { id, kind: 'handoff', intent: { kind: 'contribution', goalId: board.workspace!.goalId,
      runEpoch: attempt.runEpoch, actorSid: attempt.sid!, attemptId: attempt.attemptId, opKey: id, expectedRevision: 0 },
    sourceGroup: attempt.group, executor: { pid: process.pid, providerInstance: 'provider' }, expectedMain: head,
    workRev: 0, checkpointId: 'checkpoint', durableSeq: 0, fenceToken: id, attemptIds: [attempt.attemptId], selected: [],
    nextTree: [], treeRef: id, remaining: [], checks: [], items: [{ index: 0, operation: 'create', path: 'result.ts', parentPath: '',
      parentIdentity: 'directory', beforeIdentity: null, beforeFingerprint: null, afterFingerprint: 'result', temporary: null,
      movePeer: null, mechanism: ntfsProtection.create, volumeSerial: 'volume' }], receipts: [], state: 'prepared' };
    preparePublication(board, db, plan);
    return plan;
  }

  const preparing = start('Preparing');
  const prepared = prepare(preparing);
  expect(closeAttempt(board, preparing, 'missing-handoff').active).toBeUndefined();
  prepared.state = 'aborted';
  savePublicationPlan(board, db, prepared);

  const issuer = start('Issuer');
  const peer = start('Peer');
  const issued = prepare(issuer);
  issued.state = 'applying';
  issued.inFlight = 0;
  savePublicationPlan(board, db, issued);
  expect(() => closeAttempt(board, issuer, 'blocked', 'Could not finish the handoff')).toThrow(/WORKSPACE_BUSY.*issued write/);

  issued.state = 'recovery_required';
  issued.receipts.push({ ...issued.items[0]!, parentIdentity: 'directory', afterIdentity: 'published-file' });
  delete issued.inFlight;
  savePublicationPlan(board, db, issued);
  expect(() => closeAttempt(board, issuer, 'missing-handoff')).toThrow(/WORKSPACE_BUSY.*issued write/);
  expect(closeAttempt(board, peer, 'missing-handoff').active).toBeUndefined();
  expect(planExecution(board, issuer.id).history).toEqual([]);
  expect(requireActiveAttempt(board, issuer, issuer.sid!)).toEqual(issuer);

  board.sealedBatches = [{ batchId: issued.id, sourceGroup: issuer.group, previousRev: head, baseRev: head, treeRef: issued.treeRef,
    paths: ['result.ts'], files: [], fragments: [], attemptIds: issued.attemptIds, checks: [], outcome: 'submit',
    producerAttemptId: issuer.attemptId, ticketId: issuer.id, ticketVersion: issuer.version, receiptKey: issued.intent.opKey }];
  expect(settlePublishedAttempt(board, issuer, 'Recovered the verified handoff', evidence, issued.id).history)
    .toMatchObject([{ attemptId: issuer.attemptId, state: 'sealed', batchId: issued.id }]);
  issued.state = 'published';
  savePublicationPlan(board, db, issued);
});

test('recovery can retire the stopped epoch without admitting new native attempts', () => {
  const board = fixture();
  const claim = beginExecution(board, { name: 'Reader', parentSid: lead });
  const attempt = bindAttempt(board, startAttempt(board, claim, 'group-root', 'group-device'), 'reader-sid');
  board.workspace!.recovery = {};
  expect(() => beginExecution(board, { name: 'NewReader', parentSid: lead })).toThrow(/recovery must finish/);
  expect(closeAttempt(board, attempt, 'missing-handoff').history).toMatchObject([{ attemptId: attempt.attemptId, state: 'interrupted' }]);
  expect(executions(board).map(row => row.id)).toEqual([attempt.id]);
});

test('revising member lists and pausing or resuming a group never reassigns a live root', () => {
  const board = fixture();
  const backend = createPlanGroup(board, 'Backend', { memberNames: ['Writer', 'NewWorker'] });
  const frontend = createPlanGroup(board, 'Frontend', { memberNames: ['Writer'] });
  expect(() => nativeAttemptGroup(board, 'Writer')).toThrow(/multiple groups/);
  revisePlanGroup(board, 'Frontend', frontend.planRev, { memberNames: [] });
  const claim = beginExecution(board, { name: 'Writer', parentSid: lead });
  const active = bindAttempt(board, startAttempt(board, claim, 'backend-root', 'backend-device'), 'writer-sid');

  revisePlanGroup(board, 'Backend', backend.planRev, { memberNames: ['NewWorker'] });
  revisePlanGroup(board, 'Frontend', frontend.planRev, { memberNames: ['Writer'] });
  expect(nativeAttemptGroup(board, 'Writer').groupId).toBe('Frontend');
  pausePlanGroup(board, 'Backend', backend.planRev, true);
  expect(() => beginExecution(board, { name: 'NewWorker', parentSid: lead })).toThrow(/paused/);
  expect(requireActiveAttempt(board, active, 'writer-sid').group).toBe('Backend');
  expect(() => requireActiveAttempt(board, active, 'writer-sid', true)).toThrow(/not open/);
  pausePlanGroup(board, 'Backend', backend.planRev, false);
  expect(requireActiveAttempt(board, active, 'writer-sid', true)).toEqual(active);
  expect(executions(board).map(row => row.id)).toEqual([active.id]);
});
