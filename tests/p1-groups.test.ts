import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acceptSettledProduction, assertGroupsComplete, checkOutputs, confirmAgreement, consumeOutput, groupReviewContext, groupsProjection, proposeAgreement,
  reassignAgreement, reconcileGroupPublications, recordGroupRun, recordOutputs, requestGroupReview, settleGroupReview, submitGroup, syncOutputs, transferCommitment,
  withdrawOutput } from '../src/agreements.ts';
import { digest, git } from '../src/baseline-git.ts';
import { prepareBaseline } from '../src/baseline.ts';
import { saveRevision } from '../src/branch-state.ts';
import { contributionObjects, overlayTree, treeHash } from '../src/contribution-replay.ts';
import type { Board, Spec, Ticket } from '../src/model.ts';
import { requiredGroupCandidateChecks } from '../src/group-checks.ts';
import { bindAttempt, closeAttempt, createPlanGroup, createPlanTicket, discardPlanGroup, logicalGroup, pausePlanGroup, readyPlan, requireActiveAttempt,
  reservePlan, reviseGoalPlan, revisePlanTicket, startAttempt, type SharedAssignment } from '../src/plan.ts';
import { openWorkspaceStore } from '../src/workspace-store.ts';

const roles = { builder: 'Fixture builder' };
const head = 'baseline';
const lead = 'coordinator';
function boardFixture(): Board {
  return { goal: 'Pagination', paused: false, closed: false, tickets: [], decisions: [], workspace: { goalId: 'paging', root: 'project',
    rootIdentity: 'repo', mode: 'isolated', protocol: 1, phase: 'P1', runEpoch: 1, goalRev: 0, coordinator: { session: lead, pid: process.pid },
    baselineId: head, head } };
}
function database() {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE member_counts (base TEXT PRIMARY KEY COLLATE NOCASE, count INTEGER NOT NULL)');
  return db;
}
function duty(board: Board, group: string, taskSummary: string, patch: Partial<Spec> = {}) {
  return createPlanTicket(board, { group, title: taskSummary, taskSummary, reviewSummary: taskSummary, brief: 'Use the pinned fixture.',
    role: 'builder', reviewer: '', access: 'produce', criteria: ['unit'], resources: [`${taskSummary}.txt`], depends: [], ...patch }, roles);
}
function start(board: Board, db: Database, ticket: Ticket) {
  const [claim] = reservePlan(board, db, [ticket.id], lead, roles);
  const name = claim!.review ? `review-${claim!.review.snapshotId}` : claim!.group;
  return bindAttempt(board, startAttempt(board, claim!, `view-${name}`, `root-${name}`), `session-${claim!.attemptId}`);
}
function content(paths: readonly string[]) {
  return new Map(paths.map(path => [path, { path, mode: 0o100644, object: digest(path), size: 12 }]));
}
function stage(board: Board, db: Database, producer: SharedAssignment, output: string, paths: string[], rev: string) {
  const previousRev = board.workspace!.head!;
  board.workspace!.head = rev;
  const group = logicalGroup(board, producer.group);
  group.head = group.syncedRev = rev;
  const batchId = `batch-${rev}`;
  (board.publications ??= []).push({ batchId, previousRev, publishedRev: rev, sourceGroup: producer.group, paths,
    attemptIds: [producer.attemptId], treeRef: rev, files: [], fragments: [], diskReceipts: [] });
  recordOutputs(board, producer, [output], paths, ['the verified candidate'], { db, batchId, tree: rev, candidate: content(paths),
    checks: [{ name: 'stage-check', candidateTree: rev, outcome: 'passed' }] });
}

test('stage availability requires synchronized files; actual consumption stays distinct from pause and withdrawal', () => {
  const board = boardFixture();
  using db = database();
  const frontend = createPlanGroup(board, 'frontend');
  const backend = createPlanGroup(board, 'backend', { promises: [{ promiseId: 'pagination', output: 'K', consumerGroupIds: ['frontend'],
    contactDuty: 'backend', neededAt: 'before wiring', acceptance: 'schema available' }] });
  const producer = duty(board, 'backend', 'Contract', { outputs: [{ name: 'K', paths: ['Contract.txt'], allowedGroups: ['frontend'], criteria: ['stage-check'] }] });
  const wiring = duty(board, 'frontend', 'Wiring', { inputs: [{ ticketId: producer.id, output: 'K' }] });
  const layout = duty(board, 'frontend', 'Layout');
  const author = start(board, db, producer);
  const ref = { groupId: 'frontend', providerTicketId: producer.id, output: 'K', generation: 1 };
  expect(() => checkOutputs(board, author, ['K'], ['Contract.txt'], ['I say it passed'], { candidate: content(['Contract.txt']) })).toThrow(/verified configured check/);
  expect(() => checkOutputs(board, author, ['K'], ['Contract.txt'], ['deleted'], { candidate: content([]) })).toThrow(/missing declared output content.*Contract/);
  expect(() => checkOutputs(board, author, ['K'], ['Layout.txt'], ['check'])).toThrow(/No newly published/);
  stage(board, db, author, 'K', ['Contract.txt'], 'r1');
  expect(readyPlan(board, roles).map(t => t.id)).toEqual([layout.id]);
  expect(() => consumeOutput(board, db, undefined, ref)).toThrow(/actually synchronized/);
  frontend.head = frontend.syncedRev = 'r1';
  syncOutputs(board, 'frontend', db);
  expect(groupsProjection(board).consumption).toEqual([]);
  pausePlanGroup(board, 'backend', backend.planRev, true);
  const consumer = start(board, db, wiring);
  expect(groupsProjection(board).consumption).toContainEqual(expect.objectContaining({ ...ref, syncedRev: 'r1', consumerAttemptId: consumer.attemptId }));
  expect(() => consumeOutput(board, db, author, ref)).toThrow(/own input/);
  withdrawOutput(board, db, { providerTicketId: producer.id, output: 'K', generation: 1, reason: 'Incompatible client' });
  expect(frontend.syncedRev).toBe('r1');
  expect(groupsProjection(board).consumption).toHaveLength(1);
  expect(readyPlan(board, roles).map(t => t.id)).toContain(layout.id);
  expect(() => consumeOutput(board, db, consumer, ref)).toThrow(/actually synchronized/);
  expect(() => withdrawOutput(board, db, { providerTicketId: producer.id, output: 'K', generation: 1, reason: 'duplicate' })).toThrow(/current/);
  pausePlanGroup(board, 'backend', backend.planRev, false);
  const candidate = content(['Contract.txt']);
  const proof = { name: 'stage-check', candidateTree: 'r1', outcome: 'passed' as const };
  recordOutputs(board, author, ['K'], [], ['a fresh check of unchanged bytes'], { db, batchId: 'no-new-disk-batch', tree: 'r1', candidate, checks: [proof] });
  expect(consumeOutput(board, db, undefined, { ...ref, generation: 2 })).toMatchObject({ generation: 2, sourceRev: 'r1', syncedRev: 'r1' });
  expect(() => consumeOutput(board, db, undefined, ref)).toThrow(/actually synchronized/);
  expect(board.publications).toHaveLength(1);
});

test('explicit consumption in a bound session pins its later outputs and write admission', () => {
  const board = boardFixture();
  using db = database();
  const frontend = createPlanGroup(board, 'frontend');
  createPlanGroup(board, 'backend');
  const producer = duty(board, 'backend', 'Contract', { outputs: [{ name: 'K', paths: ['Contract.txt'], allowedGroups: ['frontend'] }] });
  const dependent = duty(board, 'frontend', 'Wiring', { outputs: [{ name: 'F', paths: ['Wiring.txt'] }] });
  const sibling = duty(board, 'frontend', 'OtherClient');
  const author = start(board, db, producer);
  const consumer = start(board, db, dependent);
  const other = start(board, db, sibling);
  const captured = { ...consumer, inputVersions: [] };
  stage(board, db, author, 'K', ['Contract.txt'], 'r1');
  frontend.head = frontend.syncedRev = 'r1';
  syncOutputs(board, frontend.groupId, db);
  const input = { groupId: frontend.groupId, providerTicketId: producer.id, output: 'K', generation: 1 };
  consumeOutput(board, db, consumer, input);
  consumeOutput(board, db, other, input);
  stage(board, db, captured, 'F', ['Wiring.txt'], 'r2');
  closeAttempt(board, captured, 'submit', 'Wiring is published', ['fixture']);
  expect(dependent.planArtifacts?.F?.state).toBe('available');
  withdrawOutput(board, db, { ...input, reason: 'The contract changed.' });
  expect(dependent.planArtifacts?.F?.state).toBe('withdrawn');
  expect(dependent.status).not.toBe('submitted');
  expect(() => requireActiveAttempt(board, other, other.sid!, true)).toThrow(/cannot execute/);
  expect(board.workspace!.head).toBe('r2');
});

test('a proposed public decision needs the coordinator and an offline question follows its replacement', () => {
  const board = boardFixture();
  using db = database();
  createPlanGroup(board, 'frontend');
  const backend = createPlanGroup(board, 'backend', { integrationOwner: 'T1' });
  const a = duty(board, backend.groupId, 'Decide', { outputs: [{ name: 'K', paths: ['Decide.txt'], allowedGroups: ['frontend'] }] });
  const b = duty(board, backend.groupId, 'Ask');
  const author = start(board, db, a);
  const caller = start(board, db, b);
  const internal = proposeAgreement(board, db, caller, { proposal: 'Empty token starts at the first page.', evidence: ['compatibility-record'] });
  expect(confirmAgreement(board, db, author, { issueId: internal.issueId, expectedVersion: 1, decision: 'accept', reason: 'Local behavior' }).decision?.by).toBe(author.member);
  const external = proposeAgreement(board, db, caller, { kind: 'question', groupIds: ['frontend'], proposal: 'Should we rename cursor?',
    affectedRefs: [{ ticketId: a.id, output: 'K' }], contactTicketId: a.id, evidence: ['private-fixture'] });
  expect(() => confirmAgreement(board, db, author, { issueId: external.issueId, expectedVersion: 1, decision: 'accept', reason: 'not delegated' })).toThrow(/Only the coordinator/);
  closeAttempt(board, author, 'interrupt');
  const successor = duty(board, backend.groupId, 'Continue', { successorOf: a.id });
  expect(reassignAgreement(board, db, { issueId: external.issueId, expectedVersion: 1, ticketId: successor.id }).contactTicketId).toBe(successor.id);
  expect(() => confirmAgreement(board, db, undefined, { issueId: external.issueId, expectedVersion: 1, decision: 'decline', reason: 'stale' })).toThrow(/current revision/);
  confirmAgreement(board, db, undefined, { issueId: external.issueId, expectedVersion: 2, decision: 'decline', reason: 'No breaking rename.' });
  expect(JSON.stringify(groupsProjection(board, 'frontend').issues)).not.toContain('private-fixture');
  expect(groupsProjection(board, 'frontend').issues).toMatchObject([{ contact: successor.id, decision: { verdict: 'decline' } }]);
});

test('transferring an unfulfilled commitment preserves the source and unblocks a floating consumer only after the successor publishes', () => {
  const board = boardFixture();
  using db = database();
  const frontend = createPlanGroup(board, 'frontend');
  createPlanGroup(board, 'replacement');
  const backend = createPlanGroup(board, 'backend', { promises: [{ promiseId: 'impl', output: 'I', consumerGroupIds: ['frontend'],
    contactDuty: 'T1', neededAt: 'before finish', acceptance: 'implementation published' }] });
  const original = duty(board, 'backend', 'Implement', { outputs: [{ name: 'I', paths: ['Implement.txt'], allowedGroups: ['frontend', 'replacement'] }] });
  const wiring = duty(board, 'frontend', 'Wire', { inputs: [{ ticketId: original.id, output: 'I' }] });
  const author = start(board, db, original);
  closeAttempt(board, author, 'interrupt');
  expect(() => discardPlanGroup(board, 'backend', backend.planRev, 'too soon')).toThrow(/unfulfilled commitment/);
  let successor = duty(board, 'replacement', 'Replace', { successorOf: original.id, inputs: [{ ticketId: original.id, output: 'I' }],
    outputs: [{ name: 'I2', paths: ['Replace.txt'], allowedGroups: ['frontend'] }] });
  expect(() => transferCommitment(board, db, { groupId: 'backend', promiseId: 'impl', planRev: backend.planRev,
    successorTicketId: successor.id, reason: 'would wait on itself' })).toThrow(/Strong milestone cycle/);
  successor = revisePlanTicket(board, successor.id, successor.version, { ...successor, inputs: [] }, roles);
  transferCommitment(board, db, { groupId: 'backend', promiseId: 'impl', planRev: backend.planRev, successorTicketId: successor.id, reason: 'New owner' });
  expect(readyPlan(board, roles).map(t => t.id)).not.toContain(wiring.id);
  const replacement = start(board, db, successor);
  stage(board, db, replacement, 'I2', ['Replace.txt'], 'r1');
  frontend.head = frontend.syncedRev = 'r1';
  syncOutputs(board, frontend.groupId, db);
  expect(readyPlan(board, roles).map(t => t.id)).toContain(wiring.id);
  expect(original.history.at(-1)?.attemptId).toBe(author.attemptId);
  expect(groupsProjection(board).groups.find(group => group.groupId === 'backend')?.commitments).toMatchObject([
    { promiseId: 'impl', providerGroupId: 'replacement', providerTicketId: successor.id, artifact: { generation: 1, sourceHead: 'r1' } },
  ]);
});

test('individual checks do not prove composition; a pinned verified rejection only reopens its producer', () => {
  const root = mkdtempSync(join(tmpdir(), 'conductor-p1-group-'));
  const originalPhase = process.env.OMP_CONDUCTOR_P1;
  const originalChecks = process.env.OMP_CONDUCTOR_P0_CHECKS;
  try {
    process.env.OMP_CONDUCTOR_P1 = '1';
    process.env.OMP_CONDUCTOR_P0_CHECKS = JSON.stringify({
      'page-fixture': [process.execPath, '--version'], 'irrelevant-check': [process.execPath, '--help'],
      'query-unit': [process.execPath, '--version'], unit: [process.execPath, '--version'], compile: [process.execPath, '--version'],
    });
    git(root, ['init', '-b', 'fixture']).check();
    writeFileSync(join(root, 'query.txt'), 'query\n');
    git(root, ['add', '--', 'query.txt']).check();
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'fixture']).check();
    const baseline = prepareBaseline(root);
    const store = openWorkspaceStore(root, 'isolated');
    try {
      store.start('Ship pagination');
      const lease = store.claimCoordinator(lead);
      store.setBaseline(baseline, lease);
      const { group, a, b, inspect } = store.mutate((board, db) => {
        const group = createPlanGroup(board, 'backend', { criteria: ['two pages have no duplicates'] });
        createPlanGroup(board, 'verification');
        const a = duty(board, 'backend', 'Query', { criteria: ['query-unit'], submissionCheck: 'query-unit' });
        const b = duty(board, 'backend', 'Decode', { submissionCheck: 'unit' });
        const inspect = duty(board, 'verification', 'Verify', { access: 'inspect', phase: 'verify', resources: [], criteria: ['two pages have no duplicates'] });
        const rev = digest('published combined tree');
        const tree = overlayTree(baseline.entries, []);
        saveRevision(db, baseline, rev, tree);
        group.head = group.syncedRev = board.workspace!.head = rev;
        for (const producer of [a, b]) {
          const author = start(board, db, producer);
          recordOutputs(board, author, [], [], ['unit log'], { db, batchId: `actual/${producer.id}`, tree: treeHash(tree),
            checks: [{ name: producer.submissionCheck!, candidateTree: treeHash(tree), outcome: 'passed' }] });
          acceptSettledProduction(board, closeAttempt(board, author, 'submit', 'Production sealed', ['unit proof']));
        }
        return { group, a, b, inspect };
      }, lease);
      expect(a.status).toBe('done');
      expect(b.status).toBe('done');
      expect(store.mutate((board, db) => submitGroup(board, db, { groupId: group.groupId, planRev: group.planRev }), lease)).toMatchObject({
        state: 'blocked', blockers: [{ blockedBy: 'two pages have no duplicates' }],
      });
      const actor = { goalId: lease.goalId, runEpoch: lease.runEpoch, actorSid: lead };
      const candidate = requestGroupReview(store, actor, 'pin-composition', { groupId: group.groupId, planRev: group.planRev, ticketId: inspect.id,
        criteria: ['two pages have no duplicates', 'query-unit'], producerTicketIds: [a.id, b.id],
        checks: [{ criterion: 'two pages have no duplicates', check: 'page-fixture' }, { criterion: 'query-unit', check: 'page-fixture' }] });
      const snapshotBoard = store.view();
      expect(groupReviewContext(snapshotBoard, candidate.snapshotId)).toMatchObject({ mainRev: candidate.tree,
        repairOwners: { 'query-unit': [a.id], 'two pages have no duplicates': [a.id, b.id] } });
      snapshotBoard.workspace!.head = digest('different-mainline');
      expect(groupReviewContext(snapshotBoard, candidate.snapshotId)).toBeUndefined();
      const reviewer = store.mutate((board, db) => start(board, db, board.tickets.find(t => t.id === inspect.id)!), lease);
      const evaluation = { outcome: 'reject' as const, summary: 'Token repeats an item.', results: [{ criterion: 'two pages have no duplicates',
        expected: '[1,2],[3,4],[5]', observed: 'duplicate:2', evidence: ['actual-run'], producerTicketIds: [a.id] }] };
      expect(() => store.mutate((board, db) => settleGroupReview(board, db, reviewer, evaluation), lease)).toThrow(/observed evidence/);
      expect(() => store.mutate((board, db) => recordGroupRun(board, db, reviewer, { tree: candidate.tree, rootIdentity: 'wrong-root', command: 'page-fixture',
        exitCode: 1, evidenceRef: 'actual-run', output: 'duplicate:2' }), lease)).toThrow(/pinned root/);
      store.mutate((board, db) => recordGroupRun(board, db, reviewer, { tree: candidate.tree, rootIdentity: reviewer.rootIdentity!, command: 'page-fixture',
        exitCode: 1, evidenceRef: 'actual-run', output: 'duplicate:2' }), lease);
      expect(() => store.mutate((board, db) => settleGroupReview(board, db, reviewer, { ...evaluation,
        results: [{ ...evaluation.results[0]!, criterion: 'query-unit', producerTicketIds: [b.id] }],
      }), lease)).toThrow(/only producers bound to this criterion/);
      expect(store.mutate((board, db) => settleGroupReview(board, db, reviewer, evaluation), lease)).toMatchObject({ state: 'reject', affectedProducerTicketIds: [a.id] });
      const failed = store.view();
      expect(groupReviewContext(failed, candidate.snapshotId)).toBeUndefined();
      expect(failed.workspace!.head).toBe(candidate.tree);
      expect(failed.tickets.map(ticket => [ticket.id, ticket.failures, ticket.status])).toEqual([[a.id, 1, 'ready'], [b.id, 0, 'done'], [inspect.id, 0, 'blocked']]);
      expect(() => assertGroupsComplete(failed)).toThrow(/Required group results/);
      const repaired = store.mutate((board, db) => {
        const ticket = board.tickets.find(t => t.id === a.id)!;
        const next = start(board, db, ticket);
        expect(next.attemptId).not.toBe(ticket.history.at(-1)?.attemptId);
        const tree = overlayTree(baseline.entries, []);
        const data = Buffer.from('query without repeated cursor\n');
        tree.set('query.txt', { ...tree.get('query.txt')!, object: contributionObjects(root).write(data), size: data.length });
        const rev = digest('forward-repair');
        saveRevision(db, baseline, rev, tree);
        const source = logicalGroup(board, 'backend');
        const previousRev = board.workspace!.head!;
        source.head = source.syncedRev = board.workspace!.head = rev;
        const batchId = 'repair-batch';
        (board.publications ??= []).push({ batchId, publishedRev: rev, previousRev, sourceGroup: source.groupId, paths: ['query.txt'],
          attemptIds: [next.attemptId], treeRef: rev, files: [], fragments: [], diskReceipts: [] });
        recordOutputs(board, next, [], ['query.txt'], ['unit log'], { db, batchId, tree: treeHash(tree),
          checks: [{ name: 'query-unit', candidateTree: treeHash(tree), outcome: 'passed' }] });
        acceptSettledProduction(board, closeAttempt(board, next, 'submit', 'Repair sealed', ['unit proof']));
        return source.planRev;
      }, lease);
      const retry = requestGroupReview(store, actor, 'pin-new-composition', { groupId: group.groupId, planRev: repaired, ticketId: inspect.id,
        criteria: ['two pages have no duplicates'], producerTicketIds: [a.id, b.id],
        checks: [{ criterion: 'two pages have no duplicates', check: 'page-fixture' }] });
      const verifier = store.mutate((board, db) => start(board, db, board.tickets.find(t => t.id === inspect.id)!), lease);
      const run = { tree: retry.tree, rootIdentity: verifier.rootIdentity!, command: 'page-fixture', exitCode: 0,
        evidenceRef: 'repair-run', output: '[1,2],[3,4],[5]' };
      expect(() => store.mutate((board, db) => recordGroupRun(board, db, verifier, { ...run, command: 'irrelevant-check' }), lease)).toThrow(/configured check/);
      store.mutate((board, db) => recordGroupRun(board, db, verifier, run), lease);
      store.mutate((board, db) => {
        expect(settleGroupReview(board, db, verifier, { outcome: 'pass', summary: 'Verified repaired pages.', results: [{
          criterion: 'two pages have no duplicates', expected: run.output, observed: run.output, evidence: [run.evidenceRef],
        }] })).toMatchObject({ state: 'pass' });
        expect(submitGroup(board, db, { groupId: 'backend', planRev: repaired })).toMatchObject({ state: 'done', batchIds: ['repair-batch'] });
        const verification = logicalGroup(board, 'verification');
        expect(submitGroup(board, db, { groupId: verification.groupId, planRev: verification.planRev })).toMatchObject({ state: 'done', batchIds: [] });
        assertGroupsComplete(board, db);
      }, lease);
      const productionCriterion = 'exact pagination evidence';
      const observed = store.mutate((board, db) => {
        reviseGoalPlan(board, 0, { text: 'Verified pagination', conditions: [{ id: 'Observation', text: 'Output remains complete.' }] });
        const source = createPlanGroup(board, 'observed', { required: false, covers: ['Observation'] });
        const producer = duty(board, source.groupId, 'Observe', { criteria: [productionCriterion], covers: ['Observation'], submissionCheck: 'compile' });
        const inspector = duty(board, source.groupId, 'Inspect', { access: 'inspect', phase: 'verify', required: false, resources: [],
          criteria: [productionCriterion] });
        const author = start(board, db, producer);
        recordOutputs(board, author, [], [], ['sealed observation'], { db, batchId: 'observation-batch', tree: retry.candidateTree,
          checks: [{ name: 'compile', candidateTree: retry.candidateTree, outcome: 'passed' }] });
        closeAttempt(board, author, 'submit', 'Production with independent verification only', ['observation']);
        return { groupId: source.groupId, planRev: source.planRev, ticketId: inspector.id, producerId: producer.id, authorId: author.attemptId,
          compileDigest: producer.submissionCheckDigest };
      }, lease);
      const independentlyAccepted = requestGroupReview(store, actor, 'independent-ticket-criterion', { ...observed,
        criteria: [productionCriterion], producerTicketIds: [observed.producerId], checks: [{ criterion: productionCriterion, check: 'page-fixture' }] });
      store.mutate((board, db) => {
        const examiner = start(board, db, board.tickets.find(t => t.id === observed.ticketId)!);
        const ref = recordGroupRun(board, db, examiner, { tree: independentlyAccepted.tree, rootIdentity: examiner.rootIdentity!, command: 'page-fixture',
          exitCode: 0, evidenceRef: 'independent-proof', output: '[1,2],[3,4],[5]' });
        settleGroupReview(board, db, examiner, { outcome: 'pass', summary: 'Accepted the ticket criterion in the pinned tree.',
          results: [{ criterion: productionCriterion, expected: 'exit:0', observed: 'exit:0', evidence: [ref] }] });
        expect(submitGroup(board, db, observed).state).toBe('done');
        const requirements = requiredGroupCandidateChecks(board);
        const owner = { ticketId: observed.producerId, attemptId: observed.authorId, version: 1 };
        expect(requirements.filter(item => item.subjectId === observed.producerId)).toEqual([
          { subjectId: observed.producerId, criterion: productionCriterion, check: expect.objectContaining({ name: 'page-fixture' }), owners: [owner] },
          { subjectId: observed.producerId, criterion: 'compile', check: { name: 'compile', digest: observed.compileDigest }, owners: [owner] },
        ]);
        expect(requirements.some(item => item.subjectId === observed.ticketId)).toBe(false);
        expect(requirements.filter(item => item.subjectId === b.id && item.check?.name === 'unit')).toHaveLength(1);
      }, lease);
      store.mutate((board, db) => {
        const changed = digest('changed independently reviewed tree');
        const tree = overlayTree(baseline.entries, []);
        const data = Buffer.from('regressed query\n');
        tree.set('query.txt', { ...tree.get('query.txt')!, object: contributionObjects(root).write(data), size: data.length });
        saveRevision(db, baseline, changed, tree);
        const previousRev = board.workspace!.head!;
        board.workspace!.head = changed;
        board.publications!.push({ batchId: 'unverified follow-on', publishedRev: changed, previousRev, sourceGroup: 'backend',
          paths: ['query.txt'], attemptIds: [], treeRef: changed, files: [], fragments: [], diskReceipts: [] });
        reconcileGroupPublications(board, db);
        const duty = board.tickets.find(t => t.id === observed.producerId)!;
        expect(duty.status).toBe('submitted');
        expect(duty.history.at(-1)?.attemptId).toBe(observed.authorId);
        expect(duty.failures).toBe(0);
        expect(submitGroup(board, db, observed)).toMatchObject({ state: 'blocked', blockers: expect.arrayContaining([
          expect.objectContaining({ blockedBy: observed.producerId }),
        ]) });
      }, lease);
    } finally { store.close(); }
  } finally {
    if (originalPhase === undefined) delete process.env.OMP_CONDUCTOR_P1;
    else process.env.OMP_CONDUCTOR_P1 = originalPhase;
    if (originalChecks === undefined) delete process.env.OMP_CONDUCTOR_P0_CHECKS;
    else process.env.OMP_CONDUCTOR_P0_CHECKS = originalChecks;
    rmSync(root, { recursive: true, force: true });
  }
});
