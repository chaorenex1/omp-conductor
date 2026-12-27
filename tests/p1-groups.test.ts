import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { digest } from '../src/baseline/baseline-git.ts';
import { checkRegistry } from '../src/collaboration/check-registry.ts';
import { treeHash, type Fragment, type Tree } from '../src/collaboration/contribution-replay.ts';
import { runSubmissionChecks, submissionCheckDefinition } from '../src/collaboration/submission-check.ts';
import { assertPlanWorkSettled } from '../src/planning/group-checks.ts';
import type { Board } from '../src/planning/model.ts';
import { bindAttempt, closeAttempt, createPlanGroup, discardPlanGroup, pausePlanGroup, settlePublishedAttempt, startAttempt } from '../src/planning/plan.ts';
import { advanceBranch } from '../src/workspace/branch-state.ts';
import { commitWindows, fragmentHistory, ledgerTransaction, writeState } from '../src/workspace/checkpoints.ts';
import { beginExecution } from './execution-fixture.ts';

const lead = 'coordinator';
const path = 'src/contract.ts';
const evidence = ['Verified the actual contract.'];

function fixture() {
  const board: Board = { goal: 'Pagination', paused: false, closed: false, tickets: [], decisions: [],
    workspace: { goalId: 'paging', root: 'workspace', rootIdentity: 'repo', mode: 'isolated', protocol: 1, runEpoch: 1,
      goalRev: 0, coordinator: { session: lead, pid: process.pid }, coordinatorMember: 'PageLead', baselineId: 'base', head: 'base' } };
  const group = createPlanGroup(board, 'backend', { memberNames: ['Author'] });
  const claim = beginExecution(board, { name: 'Author', parentSid: lead });
  const attempt = bindAttempt(board, startAttempt(board, claim, 'backend-cwd', 'backend-root'), 'author-session');
  return { board, group, attempt };
}

test('real launcher checks bind to the submitted tree, not an expert report or a changed definition', async () => {
  const { board, attempt } = fixture();
  const previous = checkRegistry.current;
  const command = [process.execPath, '--version'];
  const change = { path, mode: 0o100644, size: 3, object: digest('new') };
  const candidate: Tree = new Map([[path, change]]);
  checkRegistry.current = { validate: command };
  try {
    const definitionDigest = submissionCheckDefinition('validate')!.digest;
    const requirements = board.requiredChecks = [{ name: 'validate', definitionDigest, scope: 'development', ticketId: attempt.id }];
    expect(() => closeAttempt(board, attempt, 'submit', 'Claimed a pass in a report', evidence)).toThrow(/verified check evidence/);
    const candidateTree = treeHash(candidate);
    const checks = await runSubmissionChecks(requirements, process.cwd(), candidateTree);
    expect(checks).toEqual([{ name: 'validate', definitionDigest, candidateTree, outcome: 'passed' }]);
    board.sealedBatches = [{ batchId: 'verified-result', sourceGroup: attempt.group, previousRev: 'base', baseRev: 'base', treeRef: 'candidate',
      paths: [path], files: [{ path, before: null, after: change }], fragments: [], attemptIds: [attempt.attemptId], checks,
      outcome: 'submit', producerAttemptId: attempt.attemptId, ticketId: attempt.id, ticketVersion: attempt.version, receiptKey: 'result' }];
    expect(settlePublishedAttempt(board, attempt, 'Verified actual result', evidence, 'verified-result').history[0]).toMatchObject({
      state: 'sealed', batchId: 'verified-result',
    });
    checkRegistry.current = { validate: [...command, '--changed'] };
    await expect(runSubmissionChecks(requirements, process.cwd(), candidateTree)).rejects.toThrow(/differs from its bound definition/);
  } finally {
    checkRegistry.current = previous;
  }
});

test('group discard protects live attempts, checkpoint fences, and even generated unsealed drafts', () => {
  using db = new Database(':memory:');
  const { board, group, attempt } = fixture();
  const discard = () => discardPlanGroup(board, group.groupId, group.planRev, 'Retire group', db);
  expect(discard).toThrow(/unsettled workspace work/);
  expect(() => assertPlanWorkSettled(board, db)).toThrow(/not settled/);

  const tx = ledgerTransaction(board, db, group.groupId);
  tx.state.fence = { token: 'active-checkpoint', epoch: tx.epoch, kind: 'checkpoint' };
  writeState(tx);
  closeAttempt(board, attempt, 'interrupt');
  expect(discard).toThrow(/unsettled workspace work/);
  delete tx.state.fence;
  writeState(tx);
  assertPlanWorkSettled(board, db);

  const change = { path, mode: 0o100644, size: 5, object: digest('draft'), fileId: 'contract-file', revision: '2' };
  const draft: Fragment = { id: 'draft', revision: 1, callId: 'save-draft', attemptId: attempt.attemptId, ticketId: attempt.id,
    member: attempt.member, specRev: attempt.version, seq: 2, files: [{ path, before: null, after: change }],
    prerequisites: [], status: 'generated' };
  commitWindows(tx, { id: 'b'.repeat(64), seq: 2, changes: [change], revisions: [{ path, revision: '2' }] },
    { fragments: [draft], results: new Map() });
  pausePlanGroup(board, group.groupId, group.planRev, true);
  pausePlanGroup(board, group.groupId, group.planRev, false);
  expect(discard).toThrow(/unsettled workspace work/);
  expect(fragmentHistory(tx)).toMatchObject([draft]);
  expect(group.state).toBe('active');

  tx.state.fence = { token: 'verified-rebase', epoch: tx.epoch, generation: group.mountGeneration, kind: 'advance' };
  advanceBranch(tx, 'base', { id: 'c'.repeat(64), seq: 3, changes: [], revisions: [] }, [], [], { superseded: [draft.id] });
  expect(fragmentHistory(tx)).toEqual([]);
  expect(discard().state).toBe('discarded');

  const empty = createPlanGroup(board, 'Empty');
  expect(discardPlanGroup(board, empty.groupId, empty.planRev, 'Never used', db).state).toBe('discarded');
});
