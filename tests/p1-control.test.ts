import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { transferCommitment } from '../src/planning/agreements.ts';
import {
  assertControlFinishable, assertPublicationAllowed, assignDiagnosis, chooseAlternative, confirmControlStopped, decideFeedback,
  declareAlternatives, dispatchPlan, feedbackStatus, receiveFeedback, recordQualityFailure, reportFeedback, resolveDiagnosis,
} from '../src/planning/control.ts';
import type { Board, Spec, Ticket } from '../src/planning/model.ts';
import {
  acceptProductionEvidence, assertPlanFinishable, bindAttempt, cancelPlanTicket, closeAttempt, createPlanGroup, createPlanTicket,
  pinPlanReview, planCoverage, recordPlanArtifact, requireActiveAttempt, reservePlan, reviseGoalPlan, revisePlanTicket, settlePlanReview,
  settlePublishedAttempt, startAttempt, unblockPlanTicket,
} from '../src/planning/plan.ts';

const coordinator = 'coordinator';
const databases: Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

function fixture(mode: 'local' | 'isolated' = 'local') {
  const board: Board = { goal: 'Deliver pagination', tickets: [], decisions: [], paused: false, closed: false,
    workspace: { phase: 'P1', mode, protocol: 1, goalId: 'goal', root: 'project', rootIdentity: 'project-id',
      head: 'base', baselineId: 'base', runEpoch: 2, goalRev: 0, coordinator: { session: coordinator, pid: process.pid } } };
  const db = new Database(':memory:');
  databases.push(db);
  const add = (group: string, name: string, patch: Partial<Spec> = {}) => createPlanTicket(board, { group, name,
    access: 'produce', title: 'Pagination', brief: 'Verify ordered pages',
    depends: [], criteria: ['No duplicate pages'], resources: ['page.ts'], ...patch });
  const rename = (ticket: Ticket, name: string) => revisePlanTicket(board, ticket.id, ticket.version, { ...ticket, name });
  const reserve = (...ids: string[]) => db.transaction(() => reservePlan(board, db, ids, coordinator)).immediate();
  const start = (ticket: Ticket, cwd = ticket.groupId!) => {
    const [reservation] = reserve(ticket.id);
    return bindAttempt(board, startAttempt(board, reservation!, cwd, `${cwd}-root`), `session-${reservation!.authRev}-${ticket.id}`);
  };
  return { board, db, add, rename, reserve, start };
}
const inspect = { access: 'inspect' as const, resources: [] };

for (const mode of ['local', 'isolated'] as const) test(`${mode}: one free slot prefers the review prerequisite and preserves an unknown native start`, () => {
  const { board, add, reserve, start } = fixture(mode);
  createPlanGroup(board, 'producer');
  createPlanGroup(board, 'other');
  const producer = add('producer', 'WritePages');
  const other = add('other', 'WriteIndex');
  const initial = start(producer);
  const [pending] = reserve(other.id);
  closeAttempt(board, startAttempt(board, pending!, 'other', 'other-root'), 'unknown');
  const review = add('producer', 'CheckPages', { ...inspect, phase: 'review' });
  pinPlanReview(board, { ticketId: review.id, snapshotId: 'verified-snapshot', tree: 'candidate', producerAttemptIds: [initial.attemptId] });
  const consumer = add('other', 'ConsumePages', { edges: [{ kind: 'start', ticketId: review.id }] });
  const optional = add('producer', 'OptimizePages', { required: false, priority: 100 });
  expect(dispatchPlan(board, 2)).toMatchObject({ occupied: 2, ids: [], state: 'wait' });
  closeAttempt(board, initial, 'submit', 'Published', ['candidate']);
  expect(dispatchPlan(board, 2)).toMatchObject({ occupied: 1, ids: [review.id], state: 'dispatch' });
  expect(dispatchPlan(board, 2, ticket => ticket.id !== review.id).ids).toEqual([optional.id]);
  const pinned = start(review, 'read-only-review');
  expect(pinned.generation).toBe(0);
  expect(board.groups![0]!.view?.cwd).toBe('producer');
  expect(() => requireActiveAttempt(board, pinned, pinned.sid!, true)).toThrow(/read-only/);
  expect(() => closeAttempt(board, pinned, 'submit', 'Looks good', ['candidate'])).toThrow(/verdict protocol/);
  settlePlanReview(board, pinned, 'pass', 'No duplicate records', ['recorded-check']);
  expect(dispatchPlan(board, 2)).toMatchObject({ occupied: 1, ids: [consumer.id] });
  expect(other.active?.state).toBe('unknown');
  expect(optional.history).toEqual([]);
});

test('withdrawing a named input invalidates completed and running users of downstream ticket-only milestones', () => {
  const { board, add, rename, start } = fixture();
  createPlanGroup(board, 'contracts');
  createPlanGroup(board, 'implementation');
  const provider = add('contracts', 'WriteContract', { outputs: [{ name: 'Contract', paths: ['page.ts'], allowedGroups: ['implementation'] }] });
  const contract = { ticketId: provider.id, output: 'Contract' };
  const published = { generation: 1, sourceHead: 'published', availableTo: ['contracts', 'implementation'], state: 'available' as const };
  recordPlanArtifact(board, contract, published);
  const upstream = add('implementation', 'InspectContract', { ...inspect, inputs: [contract] });
  const legacy = add('implementation', 'CheckLegacy', { ...inspect, depends: [upstream.id] });
  const input = add('implementation', 'InspectInput', { ...inspect, inputs: [{ ticketId: legacy.id }] });
  const starter = add('implementation', 'CheckEntry', { ...inspect, edges: [{ kind: 'start', ticketId: input.id }] });
  const accepter = add('implementation', 'CheckAcceptance', { ...inspect, edges: [{ kind: 'accept', ticketId: starter.id }] });
  const independent = add('implementation', 'InspectSeparately', inspect);
  const active = start(accepter);
  closeAttempt(board, active, 'submit', 'Evidence retained until the prerequisite passes', ['accept-evidence']);
  expect(accepter.status).toBe('submitted');
  for (const ticket of [upstream, legacy, input, starter, independent]) {
    closeAttempt(board, start(ticket), 'submit', 'Dependency checked', [`evidence:${ticket.id}`]);
  }
  const chain = [upstream, legacy, input, starter, accepter];
  expect(chain.map(ticket => ticket.status)).toEqual(['done', 'done', 'done', 'done', 'done']);
  expect(chain.slice(1).map(ticket => ticket.history.at(-1)?.inputVersions)).toEqual(
    chain.slice(0, -1).map(ticket => [{ ticketId: ticket.id, ticketVersion: ticket.version, producerAttemptId: ticket.history.at(-1)?.attemptId }]),
  );
  const writer = add('implementation', 'ImplementContract', { depends: [accepter.id] });
  const writing = start(writer);
  recordPlanArtifact(board, contract, { ...published, state: 'withdrawn', availableTo: [] });
  expect(chain.every(ticket => ticket.status !== 'done')).toBe(true);
  expect(() => requireActiveAttempt(board, writing, writing.sid!, true)).toThrow(/cannot execute/);
  recordPlanArtifact(board, contract, { ...published, generation: 2, sourceHead: 'current' });
  const repairNames = ['RecheckContract', 'RecheckLegacy', 'RecheckInput', 'RecheckEntry', 'RecheckAcceptance'];
  const repaired = chain.map((ticket, index) => {
    const next = rename(ticket, repairNames[index]!);
    closeAttempt(board, start(next), 'submit', 'Rechecked on the replacement generation', [`current:${next.id}`]);
    return next;
  });
  expect(repaired.at(-1)?.status).toBe('done');
  expect(() => requireActiveAttempt(board, writing, writing.sid!, true)).toThrow(/cannot execute/);
  expect(repaired.at(-1)?.history[0]?.report?.evidence).toEqual(['accept-evidence']);
  expect(independent.status).toBe('done');
});

test('final plan closure honors a verified commitment successor without retiring the predecessor’s valid output', () => {
  const { board, db, add, start } = fixture();
  reviseGoalPlan(board, 0, { text: board.goal, conditions: [{ id: 'Paging', text: 'Provide implementation' }] });
  const group = createPlanGroup(board, 'backend', { covers: ['Paging'], promises: [
    { promiseId: 'implementation', output: 'Implementation', consumerGroupIds: [], contactDuty: 'implementer',
      neededAt: 'before finish', acceptance: 'Implementation available' },
  ] });
  const original = add('backend', 'PublishContract', { covers: ['Paging'], outputs: [
    { name: 'Contract', paths: ['page.ts'] }, { name: 'Implementation', paths: ['page.ts'] },
  ] });
  const author = start(original);
  recordPlanArtifact(board, { ticketId: original.id, output: 'Contract' },
    { state: 'available', availableTo: ['backend'], generation: 1, sourceHead: 'published-contract' });
  closeAttempt(board, author, 'blocked', 'Implementation reassigned after publishing the contract');
  const successor = add('backend', 'CompletePaging', { successorOf: original.id, covers: ['Paging'], outputs: [{ name: 'Replacement', paths: ['page.ts'] }] });
  transferCommitment(board, db, { groupId: group.groupId, promiseId: 'implementation', planRev: group.planRev,
    successorTicketId: successor.id, reason: 'The successor owns only the remaining implementation' });
  expect(() => assertPlanFinishable(board)).toThrow(/cannot be closed/);
  const replacement = start(successor);
  recordPlanArtifact(board, { ticketId: successor.id, output: 'Replacement' },
    { state: 'available', availableTo: ['backend'], generation: 1, sourceHead: 'published-implementation' });
  closeAttempt(board, replacement, 'submit', 'Replacement verified', ['implementation-evidence']);
  acceptProductionEvidence(board, successor.id);
  assertPlanFinishable(board);
  expect(original).toMatchObject({ status: 'blocked', planArtifacts: { Contract: { generation: 1, sourceHead: 'published-contract' } },
    history: [{ attemptId: author.attemptId }] });
});

test('freeze admission waives only the named verification duty and allows only its pinned root', () => {
  const { board, add, reserve, start } = fixture();
  reviseGoalPlan(board, 0, { text: board.goal, conditions: [{ id: 'Candidate', text: 'Verify the actual Git candidate' }] });
  createPlanGroup(board, 'verification', { covers: ['Candidate'] });
  const review = add('verification', 'VerifyCandidate', { ...inspect, phase: 'verify', covers: ['Candidate'] });
  const unrelated = add('verification', 'RecordPriorEvidence', { required: true });
  expect(() => assertPlanFinishable(board, review.id)).toThrow(/cannot be closed/);
  const author = start(unrelated);
  closeAttempt(board, author, 'submit', 'Prior business condition verified', ['producer-receipt']);
  acceptProductionEvidence(board, unrelated.id);
  assertPlanFinishable(board, review.id);
  expect(() => assertPlanFinishable(board)).toThrow(/cannot be closed/);
  const another = add('verification', 'CheckSupplement', { ...inspect, required: false, phase: 'verify' });
  for (const ticket of [review, another]) pinPlanReview(board, { ticketId: ticket.id,
    snapshotId: `snapshot-${ticket.id}`, tree: 'verified-candidate', producerAttemptIds: [author.attemptId] });
  Object.assign(board, { freeze: { state: 'freezing' } });
  expect(() => reserve(review.id)).toThrow(/blocked/);
  Object.assign(board, { freeze: { state: 'verifying', review: { ticketId: review.id, snapshotId: review.review!.snapshotId } } });
  expect(dispatchPlan(board, 2).ids).toEqual([review.id]);
  expect(() => assertPublicationAllowed(board, unrelated.id)).toThrow(/Final Git verification/);
  const active = start(review, 'candidate-root');
  settlePlanReview(board, active, 'pass', 'Exact clean candidate verified', ['run:clean-Git-tree']);
  assertPlanFinishable(board);
});

for (const narrow of [false, true]) test(narrow ? 'output-scoped direction preserves a sibling output and its live consumer' :
  'ticket-scoped direction withdraws published outputs and prevents admission against their old generations', () => {
  const { board, add, reserve, start } = fixture();
  createPlanGroup(board, 'producer');
  createPlanGroup(board, 'consumer');
  const source = add('producer', 'PublishOutputs', { outputs: ['Contract', 'Unrelated'].map(name => ({ name, paths: ['page.ts'], allowedGroups: ['consumer'] })) });
  const contract = { ticketId: source.id, output: 'Contract' };
  const unrelated = { ticketId: source.id, output: 'Unrelated' };
  const artifact = { generation: 1, sourceHead: 'old', availableTo: ['producer', 'consumer'], state: 'available' as const };
  recordPlanArtifact(board, contract, artifact);
  recordPlanArtifact(board, unrelated, artifact);
  const waiting = add('consumer', 'UseContract', { inputs: [contract] });
  const other = add('consumer', 'UseSiblingOutput', { inputs: [unrelated] });
  const active = start(other);
  const scope = { ticketIds: [source.id], ...(narrow ? { outputs: [contract] } : {}) };
  const feedback = receiveFeedback(board, { text: 'Change the contract', scope });
  decideFeedback(board, { feedbackIds: [feedback.feedbackId], disposition: 'accept', reason: 'Apply the changed direction', expectedGoalRev: 0 });
  expect(source.planArtifacts?.Contract?.state).toBe('withdrawn');
  expect(() => reserve(waiting.id)).toThrow(/blocked/);
  if (narrow) {
    expect(source.planArtifacts?.Unrelated?.state).toBe('available');
    expect(requireActiveAttempt(board, active, active.sid!, true).attemptId).toBe(active.attemptId);
  } else {
    expect(source.planArtifacts?.Unrelated?.state).toBe('withdrawn');
    expect(() => requireActiveAttempt(board, active, active.sid!, true)).toThrow(/cannot execute/);
  }
});

test('feedback supersedes the affected producer and consumer without clearing unrelated evidence or allowing premature finish', () => {
  const { board, add, rename, start } = fixture();
  reviseGoalPlan(board, 0, { text: board.goal, conditions: [{ id: 'Layout', text: 'Layout usable' }] });
  createPlanGroup(board, 'backend');
  createPlanGroup(board, 'frontend', { covers: ['Layout'] });
  let producer = add('backend', 'PublishCursor', { outputs: [{ name: 'Contract', paths: ['page.ts'], allowedGroups: ['frontend'] }] });
  const layout = add('frontend', 'CheckLayout', { ...inspect, covers: ['Layout'] });
  const layoutAttempt = start(layout);
  closeAttempt(board, layoutAttempt, 'submit', 'Layout passed', ['layout-evidence']);
  const original = start(producer);
  const output = { ticketId: producer.id, output: 'Contract' };
  recordPlanArtifact(board, output, { generation: 1, sourceHead: 'K1', availableTo: ['backend', 'frontend'], state: 'available' });
  closeAttempt(board, original, 'submit', 'Published K1', ['receipt-K1']);
  acceptProductionEvidence(board, producer.id);
  let consumer = add('frontend', 'UseCursor', { inputs: [output] });
  const stale = start(consumer);
  const feedback = receiveFeedback(board, { text: 'Replace cursor with pageToken', scope: { outputs: [{ ...output, generation: 1 }] } });
  expect(() => assertPublicationAllowed(board, consumer.id)).toThrow(/feedback #1/);
  expect(() => assertPublicationAllowed(board, producer.id)).toThrow(/feedback #1/);
  expect(() => assertControlFinishable(board)).toThrow(/feedback #1/);
  expect(() => reportFeedback(board, { feedbackIds: [feedback.feedbackId], text: 'I saw it' })).toThrow(/Record the decision/);
  expect(() => decideFeedback(board, { feedbackIds: [feedback.feedbackId], disposition: 'accept', reason: 'Use pageToken', expectedGoalRev: 0 })).toThrow(/Stale/);
  decideFeedback(board, { feedbackIds: [feedback.feedbackId], disposition: 'accept', reason: 'Use pageToken', expectedGoalRev: 1 });
  expect(producer.planArtifacts?.Contract).toMatchObject({ sourceHead: 'K1', state: 'withdrawn', generation: 1 });
  expect(() => requireActiveAttempt(board, stale, stale.sid!, true)).toThrow(/cannot execute/);
  expect(planCoverage(board)).toMatchObject([{ id: 'Layout', state: 'complete' }]);
  expect(reportFeedback(board, { feedbackIds: [feedback.feedbackId], text: 'Repair is underway' })[0]).toMatchObject({ executed: false, replied: false });
  const progressSent = new Map([[feedback.feedbackId, { decisionRevision: feedback.decisions.at(-1)!.revision, executed: false }]]);
  closeAttempt(board, stale, 'interrupt', 'Old input superseded');
  producer = rename(producer, 'PublishPageToken');
  const fresh = start(producer);
  assertPublicationAllowed(board, producer.id);
  recordPlanArtifact(board, output, { generation: 2, sourceHead: 'K2', availableTo: ['backend', 'frontend'], state: 'available' });
  closeAttempt(board, fresh, 'submit', 'Published K2', ['receipt-K2']);
  acceptProductionEvidence(board, producer.id);
  consumer = rename(consumer, 'UsePageToken');
  const current = start(consumer);
  expect(current.inputVersions).toEqual([{ ...output, generation: 2 }]);
  closeAttempt(board, current, 'submit', 'Used K2', ['consumer-evidence']);
  acceptProductionEvidence(board, consumer.id);
  expect(reportFeedback(board, { feedbackIds: [feedback.feedbackId], text: 'Repair not done at send time' }, progressSent)[0])
    .toMatchObject({ executed: true, replied: false });
  expect(() => assertPlanFinishable(board)).toThrow(/feedback #1/);
  reportFeedback(board, { feedbackIds: [feedback.feedbackId], text: 'K2 published and rechecked' });
  assertPlanFinishable(board);
  expect(producer.history[0]?.report?.evidence).toEqual(['receipt-K1']);
});

test('pause invalidates unused claims; issued receipts survive while stop remains visibly draining', () => {
  const { board, add, reserve, start } = fixture();
  createPlanGroup(board, 'team');
  const writer = add('team', 'WritePages');
  const waiting = add('team', 'WriteIndex');
  const active = start(writer);
  const [queued] = reserve(waiting.id);
  const pause = receiveFeedback(board, { intent: 'pause', text: 'Pause now' });
  expect(() => startAttempt(board, queued!, 'team', 'team-root')).toThrow(/stale/);
  expect(() => requireActiveAttempt(board, active, active.sid!, true)).toThrow(/cannot execute/);
  expect(() => assertPublicationAllowed(board, writer.id)).toThrow(/paused/);
  const stop = receiveFeedback(board, { intent: 'stop', text: 'Stop instead', supersedes: pause.feedbackId });
  expect(() => confirmControlStopped(board)).toThrow(/unresolved/);
  expect(() => receiveFeedback(board, { intent: 'resume', text: 'Resume too soon' })).toThrow(/settled/);
  board.publicationPending = { batchId: 'issued', state: 'applying', mainRev: 'base', sourceGroup: 'team' };
  settlePublishedAttempt(board, active, 'Issued before pause', ['verified-physical-receipts']);
  expect(() => confirmControlStopped(board)).toThrow(/publication/);
  delete board.publicationPending;
  confirmControlStopped(board);
  const resume = receiveFeedback(board, { intent: 'resume', text: 'Resume', supersedes: stop.feedbackId });
  expect(board.control?.mode).toBe('running');
  expect(reportFeedback(board, { feedbackIds: [pause.feedbackId, stop.feedbackId], text: 'Superseded directives retained' })
    .map(row => row.replied)).toEqual([true, true]);
  decideFeedback(board, { feedbackIds: [resume.feedbackId], disposition: 'accept', reason: 'Resume acknowledged', expectedGoalRev: 0 });
  reportFeedback(board, { feedbackIds: [resume.feedbackId], text: 'Dispatch reopened; no old intent was repeated' });
  assertControlFinishable(board);
  expect(writer.history[0]).toMatchObject({ state: 'sealed', report: { evidence: ['verified-physical-receipts'] } });
  expect(reserve(waiting.id)[0]?.attemptId).not.toBe(queued!.attemptId);
});

test('duplicate quality receipts count once, diagnosis must finish independently and third failure escalates', () => {
  const { board, add, rename, reserve, start } = fixture();
  createPlanGroup(board, 'team');
  let duty = add('team', 'WritePagination');
  const startup = start(duty);
  closeAttempt(board, startup, 'missing-handoff');
  expect(duty.failures).toBe(0);
  unblockPlanTicket(board, duty.id, duty.version, 'Native writer verified idle');
  const fail = (receiptId: string, name: string) => {
    duty = rename(duty, name);
    const attempt = start(duty);
    const failure = { receiptId, attemptId: attempt.attemptId, ticketId: duty.id, criterion: 'no duplicates', evidence: [`check:${receiptId}`] };
    return { failure, result: recordQualityFailure(board, failure) };
  };
  expect(fail('r1', 'ImplementPaging').result.count).toBe(1);
  const second = fail('r2', 'RepairPageOrder');
  expect(recordQualityFailure(board, second.failure).count).toBe(2);
  expect(() => recordQualityFailure(board, { ...second.failure, evidence: ['different'] })).toThrow(/different result/);
  expect(() => reserve(duty.id)).toThrow(/not dispatchable/);
  expect(() => unblockPlanTicket(board, duty.id, duty.version, 'Try again')).toThrow(/still blocked/);
  const waiting = add('team', 'InspectResult', { ...inspect, depends: [duty.id] });
  expect(() => assignDiagnosis(board, { ticketId: duty.id, diagnosticTicketId: waiting.id, version: duty.version })).toThrow(/does not wait/);
  const diagnostic = add('team', 'DiagnoseSort', inspect);
  assignDiagnosis(board, { ticketId: duty.id, diagnosticTicketId: diagnostic.id, version: duty.version });
  expect(() => revisePlanTicket(board, diagnostic.id, diagnostic.version, { ...diagnostic, access: 'produce', resources: ['page.ts'] }))
    .toThrow(/assigned diagnostic revision cannot change/);
  const plan = { ticketId: duty.id, version: duty.version, plan: 'Use a stable sort key', changes: 'Append unique ID', verification: 'Repeat page twice' };
  expect(() => resolveDiagnosis(board, plan)).toThrow(/sealed report/);
  closeAttempt(board, start(diagnostic), 'submit', 'Equal sort keys cause duplicates', ['diagnostic-run']);
  resolveDiagnosis(board, plan);
  expect(fail('r3', 'ApplyStableSort').result.count).toBe(3);
  expect(duty.status).toBe('escalated');
  expect(() => unblockPlanTicket(board, duty.id, duty.version, 'Ignore the evidence')).toThrow(/not blocked/);
  expect(dispatchPlan(board, 1)).toMatchObject({ state: 'blocked', blockers: [
    { id: duty.id, blockers: [{ blockedBy: 'r3', owner: 'coordinator' }, { blockedBy: duty.id, wakeOn: 'ticket renamed' }] },
    { id: waiting.id, chain: [{ blockedBy: duty.id }, { blockedBy: 'r3' }] },
  ] });
});

test('alternatives only authorize the chosen producer and do not allow stranding a consumer', () => {
  const { board, add, start } = fixture();
  reviseGoalPlan(board, 0, { text: board.goal, conditions: [{ id: 'Paging', text: 'Read all pages' }] });
  createPlanGroup(board, 'cursor', { covers: ['Paging'] });
  createPlanGroup(board, 'offset', { covers: ['Paging'] });
  createPlanGroup(board, 'consumer');
  const cursor = add('cursor', 'ImplementCursor', { covers: ['Paging'] });
  const offset = add('offset', 'ImplementOffset', { covers: ['Paging'] });
  const dependent = add('consumer', 'UseOffset', { depends: [offset.id] });
  declareAlternatives(board, { id: 'paging', groups: ['cursor', 'offset'], criteria: ['Handle concurrent insertion'] });
  const draft = start(offset);
  requireActiveAttempt(board, draft, draft.sid!, true);
  expect(() => assertPublicationAllowed(board, offset.id)).toThrow(/publication authority/);
  const choice = { id: 'paging', groupId: 'cursor', reason: 'No skipped records', evidence: ['comparison'] };
  expect(() => chooseAlternative(board, choice)).toThrow(/dependency/);
  cancelPlanTicket(board, dependent.id, dependent.version, 'Replace the rejected alternative dependency');
  chooseAlternative(board, choice);
  expect(() => requireActiveAttempt(board, draft, draft.sid!, true)).toThrow(/cannot execute/);
  closeAttempt(board, draft, 'interrupt', 'Alternative excluded');
  assertPublicationAllowed(board, cursor.id);
  closeAttempt(board, start(cursor), 'submit', 'Selected branch landed', ['comparison']);
  acceptProductionEvidence(board, cursor.id);
  assertPlanFinishable(board);
  expect(planCoverage(board)).toMatchObject([{ state: 'complete', groups: ['cursor'] }]);
});
