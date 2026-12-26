import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from '@oh-my-pi/pi-coding-agent';
import * as zod from '@oh-my-pi/omptype/zod';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { directoryIdentity } from '../src/baseline/baseline-git.ts';
import { dispatchPlan } from '../src/planning/control.ts';
import type { Board, Spec } from '../src/planning/model.ts';
import {
  acceptProductionEvidence, assertPlanFinishable, assertTeamName, bindAttempt, cancelPlanTicket, closeAttempt, createPlanGroup,
  createPlanTicket, pausePlanGroup, pinPlanReview, planCoverage, planWaits, readyPlan, recordPlanArtifact, requireActiveAttempt, reservePlan,
  reviseGoalPlan, revisePlanGroup, revisePlanTicket, startAttempt, unblockPlanTicket, type SharedAssignment,
} from '../src/planning/plan.ts';
import { registerPlanTools } from '../src/tools/plan-tools.ts';
import { registerHandoff, SharedExpert } from '../src/tools/expert.ts';
import { openWorkspaceStore, type WorkspaceLease, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { workspaceBackend, type Workspace } from '../src/workspace/workspace.ts';

const lead = 'coordinator-session';
const head = 'a'.repeat(64);
const roots: string[] = [];
const closers: (() => void)[] = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(mode: 'local' | 'isolated' = 'isolated') {
  const board: Board = { goal: 'Ship pagination', paused: false, closed: false, tickets: [], decisions: [],
    workspace: { goalId: 'pagination', root: 'project', rootIdentity: 'device:inode', mode, protocol: 1, runEpoch: 1, goalRev: 0,
      coordinator: { session: lead, pid: process.pid }, coordinatorMember: 'Main.PageLead', baselineId: head, head } };
  const db = new Database(':memory:');
  closers.push(() => db.close());
  return { board, reserve: (...ids: string[]) => db.transaction(() =>
    reservePlan(board, db, ids, board.workspace!.coordinator!.session)).immediate(), db };
}
function spec(group = 'backend', patch: Partial<Spec> = {}): Spec {
  return { group, name: 'PageBuilder', title: 'Implement pagination',
    brief: 'Work on the declared duty and report exact evidence.', access: 'produce',
    criteria: ['Two pages have no duplicate records.'], resources: ['src/page.ts'], depends: [], ...patch };
}
const inspect: Partial<Spec> = { access: 'inspect', resources: [], name: 'InspectPage' };

test('the planner rejects reserved, machine-generated and case-colliding names across the whole team', () => {
  const { board, reserve } = fixture();
  board.workspace!.coordinatorNames = ['PriorLead'];
  const backend = createPlanGroup(board, 'backend');
  const first = createPlanTicket(board, spec('backend', { name: 'ReadRows' }));
  for (const name of ['Main', 'integration', 'mcp', 'BLOBS', 'CON', 'COM0', 'LPT9', 'PriorLead', 'pagelead', 'BACKEND', 'readRows']) {
    expect(() => assertTeamName(board, name)).toThrow(/reserved|occupied/i);
  }
  for (const name of ['Page Lead', 'Page-Lead', 'PageLead\n', 'Équipe', '2Page', 'a'.repeat(33),
    'a8751a34-276a-4a2e-816a-a0fb875ce569', 'a8751a34276a4a2e816aa0fb875ce569', 'Scope9fe37acd', 'Reader2']) {
    expect(() => createPlanGroup(board, name)).toThrow(/team name/i);
  }
  expect(() => revisePlanGroup(board, backend.groupId, backend.planRev, {}, 'READROWS')).toThrow(/occupied/);
  expect(() => createPlanTicket(board, spec('backend', { name: 'priorlead' }))).toThrow(/occupied/);
  const second = createPlanTicket(board, spec('backend', { name: 'utf8Parser' }));
  Object.assign(second, { name: 'readrows' }); // A stale/legacy snapshot must not dispatch a colliding batch.
  expect(() => reserve(first.id, second.id)).toThrow(/blocked/);
  expect(first.active).toBeUndefined();
  expect(second.active).toBeUndefined();
  expect(dispatchPlan(board, 2)).toMatchObject({ ids: [], blockers: [
    { id: first.id, blockers: [{ reason: expect.stringMatching(/occupied/) }] },
    { id: second.id, blockers: [{ reason: expect.stringMatching(/occupied/) }] },
  ] });
});

test('an interrupted name is not refilled under the same parent, even after clearing the work blocker', () => {
  const { board, reserve, db } = fixture();
  createPlanGroup(board, 'backend');
  const first = createPlanTicket(board, spec());
  const [claim] = reserve(first.id);
  const old = bindAttempt(board, startAttempt(board, claim!, 'view', 'root'), 'old-session');
  closeAttempt(board, old, 'interrupt', 'Worker stopped.');
  unblockPlanTicket(board, first.id, first.version, 'Verified the first worker stopped.');
  const next = createPlanTicket(board, spec('backend', { name: 'PageLayout' }));
  expect(dispatchPlan(board, 2).ids).toEqual([next.id]);
  expect(() => reserve(first.id, next.id)).toThrow(/blocked/);
  expect(next.active).toBeUndefined();
  expect(() => revisePlanTicket(board, first.id, first.version, { ...first, name: 'PAGEBUILDER' })).toThrow(/already been used/);
  expect(() => reservePlan(board, db, [next.id], lead, 'Main.OtherLead')).toThrow(/native parent/);
  const retry = revisePlanTicket(board, first.id, first.version, { ...first, name: 'RepairPage' });
  const [renewed] = reserve(retry.id);
  expect(renewed).toMatchObject({ member: 'Main.PageLead.RepairPage', authRev: old.authRev + 1 });
  expect(retry.history).toMatchObject([{ member: old.member, attemptId: old.attemptId, sid: 'old-session', state: 'interrupted' }]);
  expect(() => requireActiveAttempt(board, old, 'old-session', true)).toThrow(/stale/);
});

test('a replacement coordinator can retry the same named ticket under its own native parent', () => {
  const { board, reserve } = fixture();
  createPlanGroup(board, 'backend');
  const ticket = createPlanTicket(board, spec());
  const [claim] = reserve(ticket.id);
  const old = startAttempt(board, claim!, 'old-view', 'old-root');
  closeAttempt(board, old, 'refused', 'Native admission was not confirmed.');
  expect(dispatchPlan(board, 1).ids).toEqual([]);
  board.workspace!.coordinatorNames = ['PageLead', 'RepairLead'];
  board.workspace!.coordinatorMember = 'Main.RepairLead';
  board.workspace!.coordinator = { session: 'new-coordinator-session', pid: process.pid };
  board.workspace!.runEpoch++;
  const [retry] = reserve(ticket.id);
  expect(retry).toMatchObject({ member: 'Main.RepairLead.PageBuilder', runEpoch: old.runEpoch + 1, authRev: old.authRev + 1 });
  expect(() => startAttempt(board, old, 'old-view', 'old-root')).toThrow(/stale/);
  expect(startAttempt(board, retry!, 'new-view', 'new-root').cwd).toBe('new-view');
});

test('an unstarted reservation leaves an audit entry but does not pin a duty to its original branch', () => {
  const { board, reserve } = fixture();
  createPlanGroup(board, 'backend');
  createPlanGroup(board, 'frontend');
  const ticket = createPlanTicket(board, spec());
  const [unused] = reserve(ticket.id);
  closeAttempt(board, unused!, 'refused', 'No native task started.');
  const moved = revisePlanTicket(board, ticket.id, ticket.version, { ...ticket, group: 'frontend' });
  const [next] = reserve(moved.id);
  expect(next).toMatchObject({ member: unused!.member, group: 'frontend', authRev: unused!.authRev + 1 });
  expect(moved.history).toMatchObject([{ attemptId: unused!.attemptId, group: 'backend', state: 'released' }]);
  expect(() => startAttempt(board, unused!, 'old-view', 'old-root')).toThrow(/stale/);
});

test('legacy active attempts may settle and a legacy blocked ticket can be explicitly renamed', () => {
  const { board, reserve } = fixture();
  const group = createPlanGroup(board, 'backend');
  const ticket = createPlanTicket(board, spec('backend', inspect));
  const [claim] = reserve(ticket.id);
  const oldMember = 'Main.OldLead.Builder-InspectPage';
  Object.assign(ticket, { name: undefined, taskSummary: 'InspectPage', role: 'builder' });
  Object.assign(ticket.active!, { member: oldMember, role: 'builder' });
  Object.assign(group.members[0]!, { member: oldMember, role: 'builder' });
  const old = bindAttempt(board, startAttempt(board, { ...claim!, member: oldMember }, 'view', 'root'), 'legacy-session');
  closeAttempt(board, old, 'blocked', 'No current data.');
  expect(dispatchPlan(board, 1).ids).toEqual([]);
  const moved = revisePlanTicket(board, ticket.id, ticket.version, spec('backend', { ...inspect, name: 'CheckRecords' }));
  expect(moved.history).toMatchObject([{ member: oldMember, role: 'builder', state: 'interrupted' }]);
  const [next] = reserve(moved.id);
  expect(next).toMatchObject({ member: 'Main.PageLead.CheckRecords', role: 'task' });
});

test('an interrupted final reviewer needs a new named attempt and a fresh read-only pin', () => {
  const { board, reserve } = fixture();
  createPlanGroup(board, 'backend');
  const review = createPlanTicket(board, spec('backend', { ...inspect, phase: 'review' }));
  const pin = { ticketId: review.id, snapshotId: 'first-candidate', tree: head, producerAttemptIds: [] };
  pinPlanReview(board, pin);
  board.freeze = { id: 'freeze', epoch: 1, state: 'verifying', message: 'Ship paging', review: {
    ticketId: review.id, snapshotId: pin.snapshotId, bindingId: 'frozen-binding', criteria: review.criteria,
    commands: [], owners: {}, checks: [],
  } };
  const [claim] = reserve(review.id);
  const old = bindAttempt(board, startAttempt(board, claim!, 'frozen-view', 'frozen-root'), 'reviewer-session');
  closeAttempt(board, old, 'interrupt', 'Reviewer stopped.');
  expect(board.freeze.state).toBe('blocked');
  const retry = revisePlanTicket(board, review.id, review.version, { ...review, name: 'VerifyRows' });
  expect(dispatchPlan(board, 1)).toMatchObject({ ids: [], blockers: [{ id: retry.id, blockers: [
    { reason: expect.stringMatching(/snapshot/) },
  ] }] });
  pinPlanReview(board, { ...pin, snapshotId: 'second-candidate' });
  const [next] = reserve(retry.id);
  expect(next).toMatchObject({ member: 'Main.PageLead.VerifyRows', generation: 0, review: { snapshotId: 'second-candidate' } });
  expect(retry.history).toMatchObject([{ member: old.member, review: { snapshotId: 'first-candidate' } }]);
});

for (const mode of ['local', 'isolated'] as const) test(`${mode}: empty groups pin the same published head without sharing identities or histories`, () => {
  const { board, reserve } = fixture(mode);
  const backend = createPlanGroup(board, 'backend', { purpose: 'Paging query' });
  const frontend = createPlanGroup(board, 'frontend');
  expect(backend).toMatchObject({ groupId: 'backend', head, source: { branch: 'main', head }, members: [] });
  expect(frontend).toMatchObject({ groupId: 'frontend', head, members: [] });
  const a = createPlanTicket(board, spec('backend', { outputs: [{ name: 'query', paths: ['src/page.ts'] }] }));
  const b = createPlanTicket(board, spec('frontend', { name: 'PageLayout' }));
  const [first, other] = reserve(a.id, b.id);
  expect(first!.group).toBe('backend');
  expect(other!.group).toBe('frontend');
  expect(first!.member).not.toBe(other!.member);
  const active = bindAttempt(board, startAttempt(board, first!, 'backend-view', 'backend-root'), 'backend-session');
  expect(() => revisePlanTicket(board, a.id, a.version, spec('frontend'))).toThrow(/active authority/);
  const artifact = { sourceHead: head, generation: 1, availableTo: ['backend'], state: 'available' as const };
  recordPlanArtifact(board, { ticketId: a.id, output: 'query' }, artifact);
  closeAttempt(board, active, 'blocked', 'Need query decision');
  revisePlanGroup(board, 'backend', backend.planRev, { purpose: 'Paging and compatibility' }, 'paging');
  expect(backend).toMatchObject({ groupId: 'backend', name: 'paging', head, members: [{ member: first!.member, leftSeq: expect.any(Number) }] });
  expect(() => revisePlanTicket(board, a.id, a.version, spec('frontend', { name: 'PageMigration' }))).toThrow(/create a successorOf ticket/);
  const successor = createPlanTicket(board, spec('frontend', { successorOf: a.id, name: 'ContinuePage' }));
  const [replacement] = reserve(successor.id);
  expect(backend.members[0]).toMatchObject({ attemptId: first!.attemptId, successors: [{ ticketId: successor.id, member: replacement!.member }] });
  expect(frontend.members.map(m => m.member)).toEqual([other!.member, replacement!.member]);
  expect(a.history).toMatchObject([{ member: first!.member, group: 'backend', version: a.version, state: 'interrupted' }]);
  expect(a.planArtifacts).toEqual({ query: artifact });
  expect(successor.history).toEqual([]);
  expect(successor.planArtifacts).toBeUndefined();
  expect(() => requireActiveAttempt(board, active, 'backend-session', true)).toThrow(/stale/);
});

test('a dispatch batch is all-or-nothing; each reservation binds once to its own verified generation and parent', () => {
  const { board, db, reserve } = fixture();
  createPlanGroup(board, 'backend');
  const a = createPlanTicket(board, spec());
  const b = createPlanTicket(board, spec('backend', { depends: [a.id], name: 'Consumer' }));
  expect(() => reserve(a.id, b.id)).toThrow(/blocked/);
  expect(a.active).toBeUndefined();
  expect(() => reservePlan(board, db, [a.id], 'not-coordinator')).toThrow(/current coordinator/);
  const [reservation] = reserve(a.id);
  expect(reservation!.member).toBe('Main.PageLead.PageBuilder');
  expect(() => reserve(a.id)).toThrow(/not dispatchable/);
  expect(() => startAttempt(board, { ...reservation!, parentSid: 'wrong-parent' }, 'view', 'root')).toThrow(/stale/);
  const starting = startAttempt(board, reservation!, 'view', 'root');
  expect(() => startAttempt(board, reservation!, 'view', 'root')).toThrow(/unused, unexpired reservation/);
  expect(() => bindAttempt(board, { ...starting, rootIdentity: 'other-root' }, 'session')).toThrow(/not claimable/);
  const bound = bindAttempt(board, starting, 'session');
  expect(() => bindAttempt(board, starting, 'imposter')).toThrow(/not claimable/);
  expect(() => requireActiveAttempt(board, bound, 'another-session', true)).toThrow(/bound session/);
  closeAttempt(board, bound, 'submit', 'Pagination patch shaped', ['query-check.txt']);
  expect(readyPlan(board).map(t => t.id)).not.toContain(b.id);
  acceptProductionEvidence(board, a.id);
  expect(readyPlan(board).map(t => t.id)).toContain(b.id);
  expect(() => requireActiveAttempt(board, bound, 'session', true)).toThrow(/stale/);
  const [child] = reserve(b.id);
  expect(() => startAttempt(board, child!, 'second-view', 'wrong-root')).toThrow(/different workspace root/);
  const childStarting = startAttempt(board, child!, 'view', 'root');
  expect(() => bindAttempt(board, childStarting, 'session')).toThrow(/not claimable/);
});

test('explicit start edges and depends both wait for acceptance and pin verified evidence', () => {
  const { board, reserve } = fixture();
  createPlanGroup(board, 'backend');
  const evidence = createPlanTicket(board, spec('backend', inspect));
  const upstream = createPlanTicket(board, spec('backend', { ...inspect, name: 'CheckSource', edges: [{ kind: 'accept', ticketId: evidence.id }] }));
  const downstream = createPlanTicket(board, spec('backend', { ...inspect, name: 'CheckResult', edges: [{ kind: 'accept', ticketId: upstream.id }] }));
  const explicitStart = createPlanTicket(board, spec('backend', { ...inspect, name: 'ReadEvidence', edges: [{ kind: 'start', ticketId: upstream.id }] }));
  const legacy = createPlanTicket(board, spec('backend', { ...inspect, name: 'CheckLegacy', depends: [upstream.id] }));
  const submit = (id: string) => {
    const [attempt] = reserve(id);
    const active = bindAttempt(board, startAttempt(board, attempt!, 'backend-view', 'backend-root'), `session-${id}`);
    return closeAttempt(board, active, 'submit', 'Inspection completed.', ['inspection.txt']);
  };
  expect(submit(upstream.id).status).toBe('submitted');
  expect(submit(downstream.id).status).toBe('submitted');
  const ready = readyPlan(board).map(t => t.id);
  expect(ready).not.toContain(legacy.id);
  expect(ready).not.toContain(explicitStart.id);
  submit(evidence.id);
  expect(upstream.status).toBe('done');
  expect(downstream.status).toBe('done');
  const expectedInput = { ticketId: upstream.id, ticketVersion: upstream.version, producerAttemptId: upstream.history.at(-1)!.attemptId };
  for (const attempt of reserve(explicitStart.id, legacy.id)) expect(attempt.inputVersions).toEqual([expectedInput]);
});

test('cancelling a named-output integrator cannot strand live collaborators', () => {
  const { board } = fixture();
  createPlanGroup(board, 'backend');
  const outputs = [{ name: 'contract', paths: ['src/page.ts'] }];
  const integrator = createPlanTicket(board, spec('backend', { outputs }));
  const collaborator = createPlanTicket(board, spec('backend', { name: 'PageCollaborator', outputs, integrator: integrator.id }));
  expect(() => cancelPlanTicket(board, integrator.id, integrator.version, 'Remove the duty.')).toThrow(/integrator/i);
  expect(integrator.status).toBe('ready');
  cancelPlanTicket(board, collaborator.id, collaborator.version, 'Remove the collaboration.');
  expect(cancelPlanTicket(board, integrator.id, integrator.version, 'Remove the duty.').status).toBe('cancelled');
});

test('named-output collaborators must point directly at an actual integrator, regardless of ticket order', () => {
  const { board } = fixture();
  createPlanGroup(board, 'backend');
  const outputs = [{ name: 'contract', paths: ['src/page.ts'] }];
  const earlier = createPlanTicket(board, spec());
  const integrator = createPlanTicket(board, spec('backend', { name: 'PageIntegrator', outputs }));
  const collaborator = revisePlanTicket(board, earlier.id, earlier.version, spec('backend', { outputs, integrator: integrator.id }));
  expect(() => revisePlanTicket(board, integrator.id, integrator.version, { ...integrator, integrator: collaborator.id })).toThrow(/integrator/i);
  recordPlanArtifact(board, { ticketId: integrator.id, output: 'contract' },
    { sourceHead: head, generation: 1, availableTo: ['backend'], state: 'available' });
  expect(board.tickets.find(t => t.id === integrator.id)?.planArtifacts?.contract).toMatchObject({ state: 'available' });
});

test('revising one condition invalidates the shared attempt until successors cover its entire duty', () => {
  const { board, reserve } = fixture();
  const unchanged = { id: 'Layout', text: 'Keep the layout.' };
  reviseGoalPlan(board, 0, { text: board.goal, conditions: [{ id: 'Compat', text: 'Recognize blank input.' }, unchanged] });
  createPlanGroup(board, 'backend', { covers: ['Compat', 'Layout'] });
  const prior = createPlanTicket(board, spec('backend', { ...inspect, covers: ['Compat', 'Layout'] }));
  const submit = (id: string) => {
    const [attempt] = reserve(id);
    const active = bindAttempt(board, startAttempt(board, attempt!, 'backend-view', 'backend-root'), `session-${id}`);
    closeAttempt(board, active, 'submit', 'Verified inputs.', [`evidence-${id}.txt`]);
  };
  submit(prior.id);
  reviseGoalPlan(board, 1, { text: board.goal, conditions: [{ id: 'Compat', text: 'Null input is now supported.' }, unchanged] });
  expect(planCoverage(board)).toMatchObject([{ state: 'planned' }, { state: 'planned' }]);
  const successor = createPlanTicket(board, spec('backend', { ...inspect, name: 'CheckCompat', covers: ['Compat'], successorOf: prior.id }));
  submit(successor.id);
  expect(planCoverage(board)).toMatchObject([
    { state: 'complete', tickets: [{ id: prior.id, responsible: false }, { id: successor.id, status: 'done', responsible: true }] },
    { state: 'planned', tickets: [{ id: prior.id, responsible: true }] },
  ]);
  expect(() => assertPlanFinishable(board)).toThrow(/cannot be closed/);
  const layout = createPlanTicket(board, spec('backend', { ...inspect, name: 'CheckLayout', covers: ['Layout'], successorOf: prior.id }));
  submit(layout.id);
  assertPlanFinishable(board);
  expect(prior.history[0]).toMatchObject({ conditionRevisions: { Compat: 1, Layout: 1 } });
  expect(successor.history[0]).toMatchObject({ conditionRevisions: { Compat: 2 } });
});

test('review and verification duties remain pending without a pinned candidate snapshot', () => {
  const { board, reserve } = fixture();
  createPlanGroup(board, 'backend');
  const review = createPlanTicket(board, spec('backend', { ...inspect, name: 'ReviewQuery', phase: 'review' }));
  const verify = createPlanTicket(board, spec('backend', { ...inspect, name: 'VerifyCandidate', phase: 'verify' }));
  const work = createPlanTicket(board, spec('backend', inspect));
  expect(readyPlan(board).map(t => t.id)).toEqual([work.id]);
  expect(planWaits(board)).toMatchObject([
    { id: review.id, blockers: [{ reason: expect.stringMatching(/snapshot/i) }] },
    { id: verify.id, blockers: [{ reason: expect.stringMatching(/snapshot/i) }] },
  ]);
  expect(() => reserve(work.id, verify.id)).toThrow(/blocked/);
  expect(readyPlan(board).map(t => t.id)).toEqual([work.id]);
});

test('blocking milestone cycles reject the entire revision and observation cycles are schedulable', () => {
  const { board } = fixture();
  createPlanGroup(board, 'backend');
  const first = createPlanTicket(board, spec());
  const second = createPlanTicket(board, spec('backend', { name: 'WatchPage', edges: [{ kind: 'observe', ticketId: first.id }] }));
  const observed = revisePlanTicket(board, first.id, first.version, spec('backend', { edges: [{ kind: 'observe', ticketId: second.id }] }));
  expect(readyPlan(board).map(t => t.id)).toEqual([first.id, second.id]);
  const waiting = revisePlanTicket(board, second.id, second.version, { ...second, edges: [{ kind: 'start', ticketId: first.id }] });
  expect(() => revisePlanTicket(board, first.id, observed.version, spec('backend', { edges: [{ kind: 'accept', ticketId: second.id }] })))
    .toThrow(/Strong milestone cycle:.*\[accept\].*\[start\]/);
  expect(board.tickets[0]).toBe(observed);
  expect(board.tickets[1]).toBe(waiting);
  expect(planWaits(board)).toMatchObject([{ id: second.id, chain: [{ blockedBy: first.id, owner: 'backend' }] }]);
});

test('same-path collaboration allows independent outputs, not multiple undeclared owners', () => {
  const { board, reserve } = fixture();
  createPlanGroup(board, 'backend');
  const page = { name: 'page', paths: ['src/page.ts'] };
  const a = createPlanTicket(board, spec('backend', { outputs: [page], sharedResources: ['port:8000'],
    edges: [{ kind: 'exclusive', resource: 'port:8000' }] }));
  const b = createPlanTicket(board, spec('backend', { name: 'PageCompat', outputs: [{ name: 'compatibility', paths: ['src/page.ts'] }],
    sharedResources: ['port:8000'] }));
  expect(() => createPlanTicket(board, spec('backend', { name: 'DuplicatePage', outputs: [page] }))).toThrow(/Duplicate output page/);
  const shared = createPlanTicket(board, spec('backend', { name: 'IntegratePage', outputs: [page], integrator: a.id }));
  expect(reserve(a.id, b.id, shared.id).map(r => r.id)).toEqual([a.id, b.id, shared.id]);
  expect(() => createPlanTicket(board, spec('backend', { name: 'OutsideScope', resources: ['src'], outputs: [{ name: 'x', paths: ['src2/page.ts'] }] })))
    .toThrow(/outside declared write resources/);
  expect(() => createPlanTicket(board, spec('backend', { ...inspect, resources: ['src/page.ts'] }))).toThrow(/Read-only/);
  expect(() => createPlanTicket(board, spec('backend', { name: 'GitFileCheck', resources: ['.git/config'] }))).toThrow(/Git metadata/);
});

test('required coverage survives cancellation and disputes do not block independent investigation', () => {
  const { board, reserve } = fixture();
  reviseGoalPlan(board, 0, { text: board.goal, conditions: [{ id: 'Legacy', text: 'Keep legacy clients.' },
    { id: 'New', text: 'Accept new inputs.', disputed: true }] });
  createPlanGroup(board, 'backend', { covers: ['Legacy', 'New'] });
  const legacy = createPlanTicket(board, spec('backend', { covers: ['Legacy'] }));
  const newClient = createPlanTicket(board, spec('backend', { name: 'NewClient', covers: ['New'] }));
  const investigation = createPlanTicket(board, spec('backend', { ...inspect, name: 'ResearchInput', covers: ['New'] }));
  cancelPlanTicket(board, legacy.id, legacy.version, 'Replace the implementation.');
  expect(planCoverage(board)).toMatchObject([{ id: 'Legacy', state: 'uncovered' }, { id: 'New', state: 'disputed' }]);
  expect(() => assertPlanFinishable(board)).toThrow(/cannot be closed/);
  expect(() => reserve(newClient.id)).toThrow(/blocked/);
  const [reserved] = reserve(investigation.id);
  expect(reserved).toMatchObject({ role: 'task', member: 'Main.PageLead.ResearchInput' });
  const bound = bindAttempt(board, startAttempt(board, reserved!, 'view', 'root'), 'inspect-session');
  expect(() => requireActiveAttempt(board, bound, 'inspect-session', true)).toThrow(/read-only/);
  closeAttempt(board, bound, 'submit', 'Observed legacy input handling.', ['request.log']);
  expect(investigation.status).toBe('done');
});

test('cross-group start waits on observed artifact generation; acceptance waits on completion', () => {
  const { board, reserve } = fixture();
  const group = createPlanGroup(board, 'backend');
  createPlanGroup(board, 'frontend');
  const a = createPlanTicket(board, spec('backend', { outputs: [{ name: 'contract', paths: ['src/page.ts'], allowedGroups: ['frontend'] }] }));
  const b = createPlanTicket(board, spec('frontend', { ...inspect, edges: [
    { kind: 'start', ticketId: a.id, output: 'contract' }, { kind: 'accept', ticketId: a.id },
  ] }));
  const [producer] = reserve(a.id);
  const running = bindAttempt(board, startAttempt(board, producer!, 'backend-view', 'back'), 'producer');
  const artifact = { generation: 1, sourceHead: 'published-k1', state: 'available' as const, availableTo: ['backend'] };
  recordPlanArtifact(board, { ticketId: a.id, output: 'contract' }, artifact);
  expect(readyPlan(board)).toEqual([]);
  recordPlanArtifact(board, { ticketId: a.id, output: 'contract' }, { ...artifact, availableTo: ['backend', 'frontend'] });
  pausePlanGroup(board, 'backend', group.planRev, true);
  const [consumer] = reserve(b.id);
  const inspecting = bindAttempt(board, startAttempt(board, consumer!, 'frontend-view', 'front'), 'consumer');
  recordPlanArtifact(board, { ticketId: a.id, output: 'contract' }, { ...artifact, state: 'withdrawn' });
  recordPlanArtifact(board, { ticketId: a.id, output: 'contract' }, { ...artifact, generation: 2, availableTo: ['backend', 'frontend'] });
  expect(() => closeAttempt(board, inspecting, 'submit', 'Inspected K1.', ['k1'])).toThrow(/cannot execute/);
  closeAttempt(board, inspecting, 'blocked', 'Input generation replaced');
  pausePlanGroup(board, 'backend', group.planRev, false);
  closeAttempt(board, running, 'submit', 'Produced contract.', ['k2']);
  expect(a.status).toBe('submitted');
});

test('equal-priority groups round robin while pause invalidates only its unlaunched reservations', () => {
  const { board, reserve } = fixture();
  const alpha = createPlanGroup(board, 'alpha');
  createPlanGroup(board, 'beta');
  const a1 = createPlanTicket(board, spec('alpha'));
  const a2 = createPlanTicket(board, spec('alpha', { name: 'PageCompat' }));
  const b1 = createPlanTicket(board, spec('beta', { name: 'PageLayout' }));
  expect(readyPlan(board).map(t => t.id)).toEqual([a1.id, b1.id, a2.id]);
  const [original] = reserve(a1.id);
  expect(readyPlan(board, 1).map(t => t.id)).toEqual([b1.id]);
  pausePlanGroup(board, 'alpha', alpha.planRev, true);
  expect(a1.active).toBeUndefined();
  expect(readyPlan(board).map(t => t.id)).toEqual([b1.id]);
  expect(() => startAttempt(board, original!, 'view', 'root')).toThrow(/stale/);
  pausePlanGroup(board, 'alpha', alpha.planRev, false);
  const [retry] = reserve(a1.id);
  expect(retry!.attemptId).not.toBe(original!.attemptId);
  expect(retry!.authRev).toBe(original!.authRev + 1);
  expect(retry!.member).toBe(original!.member);
});

test('only an unlaunched reservation expires; unknown startup holds the duty until reconciled', () => {
  const { board, reserve } = fixture();
  createPlanGroup(board, 'backend');
  const a = createPlanTicket(board, spec());
  const [expired] = reserve(a.id);
  a.active!.reservedUntil = Date.now() - 1;
  expect(readyPlan(board).map(t => t.id)).toEqual([a.id]);
  expect(() => startAttempt(board, expired!, 'view', 'root')).toThrow(/unexpired/);
  const [fresh] = reserve(a.id);
  expect(a.history[0]).toMatchObject({ attemptId: expired!.attemptId, reason: 'Reservation expired before launch.' });
  const starting = startAttempt(board, fresh!, 'view', 'root');
  closeAttempt(board, starting, 'unknown');
  a.active!.reservedUntil = Date.now() - 1;
  expect(() => reserve(a.id)).toThrow(/unknown/);
  expect(bindAttempt(board, starting, 'confirmed-session')).toMatchObject({ attemptId: fresh!.attemptId, sid: 'confirmed-session' });
});

function planningTools(root: string, store: WorkspaceStore, lease?: WorkspaceLease) {
  type Tool = ToolDefinition<zod.ZodLikeSchema<unknown>>;
  const tools = new Map<string, Tool>();
  const pi = { zod, registerTool: (tool: Tool) => tools.set(tool.name, tool) } as unknown as ExtensionAPI;
  registerPlanTools(pi, {
    store: () => store, ...(lease && { lease: () => lease }),
    authorize(ctx, _access, board) {
      const actorSid = ctx.agent.id;
      const attempt = board.tickets.find(ticket => ticket.active?.sid === actorSid)?.active as SharedAssignment | undefined;
      return { actorSid, attempt };
    },
  });
  async function execute(toolName: string, key: string, input: unknown, actorSid = lead) {
    const tool = tools.get(toolName)!;
    const ctx = { cwd: root, agent: { id: actorSid, name: 'task', kind: 'sub', depth: 1 } } as ExtensionContext;
    return (await tool.execute(key, tool.parameters.parse(input), undefined, undefined, ctx)).details;
  }
  return { pi, tools, execute };
}

function toolFixture() {
  const root = mkdtempSync(join(tmpdir(), 'conductor-plan-'));
  roots.push(root);
  for (const args of [['init', '-q'], ['-c', 'user.name=Planning Test', '-c', 'user.email=plan@example.invalid', '-c', 'commit.gpgsign=false',
    'commit', '-qm', 'Initial input', '--allow-empty']]) {
    const result = Bun.spawnSync(['git', '-C', root, ...args]);
    if (result.exitCode) throw new Error(result.stderr.toString());
  }
  const store = openWorkspaceStore(root, 'isolated');
  closers.push(() => store.close());
  store.start('Read one input');
  const lease = store.claimCoordinator(lead);
  store.setBaseline(prepareBaseline(root), lease);
  const { pi, tools, execute } = planningTools(root, store, lease);
  const diskIdentity = directoryIdentity(root);
  let expert: SharedExpert;
  registerHandoff(pi, () => expert);
  async function handoff(id: string) {
    const actorSid = `session-${id}`;
    const attempt = store.mutate((board, db) => {
      const [reserved] = reservePlan(board, db, [id], lead);
      return bindAttempt(board, startAttempt(board, reserved!, root, diskIdentity), actorSid);
    }, lease);
    const ctx = { cwd: root, agent: { id: attempt.member, name: attempt.role, kind: 'sub', depth: 2, parentId: 'coordinator' },
      sessionManager: { getSessionId: () => actorSid }, getAsyncJobSnapshot: () => undefined } as unknown as ExtensionContext;
    // Only provider health is substituted; the actual handoff, operation ledger, and control transaction run.
    const provider = { status: async () => ({ backend: workspaceBackend!, epoch: lease.runEpoch, instance: 'test-isolated',
      pid: process.pid, mountRoot: root, rootIdentity: diskIdentity,
      views: { [attempt.group]: { cwd: root, rootIdentity: diskIdentity, generation: attempt.generation!, seq: 0, writableHandles: 0 } } }) } satisfies Pick<Workspace, 'status'>;
    expert = new SharedExpert(store, provider as Workspace, attempt, ctx, diskIdentity);
    const tool = tools.get('handoff')!;
    return (await tool.execute(`submit-${id}`, tool.parameters.parse({
      outcome: 'submit', summary: 'Verified input.', evidence: [`inspection-${id}.txt`],
    }), undefined, undefined, ctx)).details;
  }
  return { store, lease, execute, handoff };
}

test('the workspace board and inbox are readable before the first goal', async () => {
  const root = mkdtempSync(join(tmpdir(), 'conductor-empty-board-'));
  roots.push(root);
  const store = openWorkspaceStore(root, 'isolated');
  closers.push(() => store.close());
  const { execute } = planningTools(root, store);
  expect(await execute('board', 'unstarted', {})).toMatchObject({
    goal: '', groups: [], tickets: [], ready: [], coverage: [], collaboration: { items: [], unread: 0 },
  });
  expect(await execute('board', 'filled-overview', { action: 'view', id: '', groupId: '' }))
    .toEqual(await execute('board', 'plain-overview', {}));
  expect(await execute('board_query', 'unstarted-inbox', { view: 'inputs' }))
    .toEqual({ items: [], nextCursor: 0, readCursor: 0, unread: 0 });
});

test('registered ticket planning pins only launcher-defined production checks', async () => {
  const { store, execute } = toolFixture();
  const previous = process.env.OMP_CONDUCTOR_P0_CHECKS;
  const command = [process.execPath, '--eval', '/* private launcher arguments */'];
  const gated = { action: 'create', spec: spec('backend', { submissionCheck: 'typecheck' }) };
  try {
    await execute('group', 'group', { action: 'create', name: 'backend' });
    process.env.OMP_CONDUCTOR_P0_CHECKS = JSON.stringify({ typecheck: 'node script' });
    expect(await execute('ticket', 'shell', gated)).toMatchObject({ state: 'blocked' });
    process.env.OMP_CONDUCTOR_P0_CHECKS = JSON.stringify({ typecheck: ['relative.exe'] });
    expect(await execute('ticket', 'relative', gated)).toMatchObject({ state: 'blocked' });
    process.env.OMP_CONDUCTOR_P0_CHECKS = JSON.stringify({ typecheck: command });
    expect(await execute('ticket', 'read-only', { ...gated, spec: { ...gated.spec, ...inspect } }))
      .toMatchObject({ state: 'blocked', message: expect.stringMatching(/only production/i) });
    const created = await execute('ticket', 'gated', gated);
    expect(created).toMatchObject({ id: 'T1', ticket: { submissionCheck: 'typecheck' } });
    const { submissionCheckDigest } = store.view().tickets[0]!;
    expect(submissionCheckDigest).toMatch(/^[a-f0-9]{64}$/);
    const revise = { action: 'revise', id: 'T1', version: 1, spec: spec('backend', { title: 'New title' }) };
    await expect(execute('ticket', 'expert-removal', revise, 'expert')).rejects.toThrow(/current coordinator/);
    expect(await execute('ticket', 'omitted-check', revise)).toMatchObject({ ticket: { submissionCheck: 'typecheck', version: 2 } });
    expect(await execute('ticket', 'read-only-revision', { ...revise, version: 2, spec: spec('backend', inspect) }))
      .toMatchObject({ state: 'blocked', message: expect.stringMatching(/only production/i) });
    process.env.OMP_CONDUCTOR_P0_CHECKS = JSON.stringify({ typecheck: [...command, 'different'] });
    expect(await execute('ticket', 'drift', { ...revise, version: 2 }))
      .toMatchObject({ state: 'blocked', message: expect.stringMatching(/differs/) });
    expect(store.view().tickets[0]).toMatchObject({ submissionCheckDigest, version: 2 });
    const view = JSON.stringify(await execute('board', 'public', {}));
    for (const value of [JSON.stringify(created), view]) {
      expect(value).not.toMatch(/submissionCheckDigest|private launcher arguments/);
      expect(value).toContain('typecheck');
    }
  } finally {
    if (previous === undefined) delete process.env.OMP_CONDUCTOR_P0_CHECKS;
    else process.env.OMP_CONDUCTOR_P0_CHECKS = previous;
  }
});

test('registered handoff advances delayed acceptance transitively but does not promote stale submissions', async () => {
  const { store, lease, execute, handoff } = toolFixture();
  store.mutate(state => reviseGoalPlan(state, 0, { text: state.goal, conditions: [{ id: 'Compat', text: 'Accept lost input.' }] }), lease);
  await execute('group', 'group', { action: 'create', name: 'backend', covers: ['Compat'] });
  const create = (name: string, patch?: Partial<Spec>) =>
    execute('ticket', name, { action: 'create', spec: spec('backend', { ...inspect, name, ...patch }) });
  await create('Downstream');
  await create('Middle');
  await create('Source');
  await create('StaleAcceptance', { covers: ['Compat'], edges: [{ kind: 'accept', ticketId: 'T3' }] });
  await create('Consumer', { edges: [{ kind: 'start', ticketId: 'T1' }] });
  const revise = (id: string, name: string, provider: string) => execute('ticket', `patch-${id}`, {
    action: 'revise', id, version: 1, spec: spec('backend', { ...inspect, name, edges: [{ kind: 'accept', ticketId: provider }] }),
  });
  await revise('T1', 'Downstream', 'T2');
  await revise('T2', 'Middle', 'T3');
  for (const id of ['T1', 'T2', 'T4']) expect(await handoff(id)).toMatchObject({ state: 'succeeded' });
  expect(await execute('board', 'pending', {})).toMatchObject({ ready: ['T3'] });
  store.mutate(state => reviseGoalPlan(state, 1, { text: state.goal, conditions: [{ id: 'Compat', text: 'Accept null input.' }] }), lease);
  expect(await handoff('T3')).toMatchObject({ state: 'succeeded' });
  expect(await execute('board', 'after-source', {})).toMatchObject({
    ready: ['T5'], coverage: [{ id: 'Compat', state: 'planned' }],
  });
  expect(store.view().tickets.map(t => t.status)).toEqual(['done', 'done', 'done', 'pending', 'ready']);
  expect(store.view().tickets[3]!.history[0]).toMatchObject({ conditionRevisions: { Compat: 1 } });
  await handoff('T5');
  expect(() => assertPlanFinishable(store.view())).toThrow(/cannot be closed/);
  expect(await create('CurrentCompat', { covers: ['Compat'], successorOf: 'T4' })).toMatchObject({ id: 'T6' });
  await handoff('T6');
  assertPlanFinishable(store.view());
  expect(store.view().tickets[3]!.history).toMatchObject([{ conditionRevisions: { Compat: 1 }, state: 'sealed' }]);
});

test('registered duties split a predecessor along disjoint conditions, not by erasing uncovered responsibilities', async () => {
  const { store, lease, execute, handoff } = toolFixture();
  const goal = (revision: number, compat: string, layout: string) => store.mutate(state =>
    reviseGoalPlan(state, revision, { text: state.goal, conditions: [{ id: 'Compat', text: compat }, { id: 'Layout', text: layout }] }), lease);
  goal(0, 'Accept blank inputs.', 'Keep the layout.');
  await execute('group', 'group', { action: 'create', name: 'backend', covers: ['Compat', 'Layout'] });
  const create = (name: string, covers: string[], successorOf?: string) =>
    execute('ticket', name, { action: 'create', spec: spec('backend', { ...inspect, name, covers, successorOf }) });
  expect(await create('original', ['Compat', 'Layout'])).toMatchObject({ id: 'T1' });
  await handoff('T1');
  goal(1, 'Accept null inputs.', 'Keep the layout.');
  expect(await create('compat', ['Compat'], 'T1')).toMatchObject({ id: 'T2' });
  await handoff('T2');
  goal(2, 'Accept null inputs.', 'Keep the revised layout.');
  expect(await create('duplicate', ['Compat', 'Layout'], 'T1')).toMatchObject({ state: 'blocked' });
  expect(await execute('board', 'uncovered-layout', {})).toMatchObject({ coverage: [
    { id: 'Compat', state: 'complete' }, { id: 'Layout', state: 'planned', tickets: [{ id: 'T1', responsible: true }] },
  ] });
  expect(await create('layout', ['Layout'], 'T1')).toMatchObject({ id: 'T3' });
  await handoff('T3');
  expect(await execute('board', 'split-covered', {})).toMatchObject({ coverage: [
    { id: 'Compat', state: 'complete', tickets: [{ id: 'T1', responsible: false }, { id: 'T2', responsible: true }] },
    { id: 'Layout', state: 'complete', tickets: [{ id: 'T1', responsible: false }, { id: 'T3', responsible: true }] },
  ] });
  const state = store.view();
  expect(state.tickets[0]!.history[0]).toMatchObject({ conditionRevisions: { Compat: 1, Layout: 1 } });
  expect(state.groups![0]!.members[0]).toMatchObject({ successors: [
    { ticketId: 'T2', member: state.tickets[1]!.history[0]!.member },
    { ticketId: 'T3', member: state.tickets[2]!.history[0]!.member },
  ] });
});

test('planning tools show cross-group progress without exposing mounted paths', async () => {
  const { store, lease, execute } = toolFixture();
  await execute('group', 'own-group', { action: 'create', name: 'backend' });
  await execute('group', 'other-group', { action: 'create', name: 'frontend' });
  const otherView = 'hidden-frontend-mount';
  store.mutate((board, db) => {
    const self = createPlanTicket(board, spec('backend', inspect));
    const prior = createPlanTicket(board, spec('frontend', { ...inspect, name: 'PriorInspector' }));
    const current = createPlanTicket(board, spec('frontend', { ...inspect, name: 'CurrentInspector' }));
    const [owner, old, active] = reservePlan(board, db, [self.id, prior.id, current.id], lead);
    bindAttempt(board, startAttempt(board, owner!, 'own-backend-mount', 'own-root'), 'backend-session');
    const attempt = bindAttempt(board, startAttempt(board, old!, otherView, 'other-root'), 'frontend-prior');
    closeAttempt(board, attempt, 'blocked', `Inspection could not read ${otherView}`);
    bindAttempt(board, startAttempt(board, active!, otherView, 'other-root'), 'frontend-active');
  }, lease);
  const own = await execute('board', 'own-board', { groupId: 'backend' }, 'backend-session');
  expect(own).toMatchObject({ groups: [{ cwd: 'own-backend-mount', active: [{ cwd: 'own-backend-mount' }] }] });
  const coordinator = await execute('board', 'coordinator-board', { groupId: 'frontend' });
  expect(coordinator).toMatchObject({ groups: [{ cwd: otherView, active: [{ cwd: otherView }] }],
    tickets: [{ history: [{ cwd: otherView }] }, { active: { cwd: otherView } }] });
  const crossBoard = await execute('board', 'cross-board', { groupId: 'frontend' }, 'backend-session');
  const publicProgress = [{ id: 'T2', status: 'blocked' }, { id: 'T3', member: expect.any(String) }];
  expect(crossBoard).toMatchObject({ groups: [{ groupId: 'frontend' }], tickets: publicProgress });
  expect(JSON.stringify(crossBoard)).not.toContain(otherView);
  const crossTodo = await execute('team_todo', 'cross-todo', { groupId: 'frontend' }, 'backend-session');
  expect(crossTodo).toMatchObject({ groups: [{ groupId: 'frontend' }], duties: publicProgress });
  expect(JSON.stringify(crossTodo)).not.toContain(otherView);
});

test('registered planning tools enforce the coordinator lease, replay receipts, and do not publish session authorization', async () => {
  const { store, lease, execute } = toolFixture();
  await expect(execute('group', 'imposter', { action: 'create', name: 'backend' }, 'expert')).rejects.toThrow(/current coordinator/);
  await execute('group', 'group-create', { action: 'create', name: 'backend' });
  const input = { action: 'create', spec: spec() };
  const created = await execute('ticket', 'ticket-create', input);
  expect(await execute('ticket', 'ticket-create', input)).toEqual(created);
  await expect(execute('ticket', 'ticket-create', { ...input, spec: { ...input.spec, title: 'Other request' } })).rejects.toThrow(/KEY_REUSED/);
  expect(await execute('board_query', 'receipt-read', { action: 'receipt', attemptId: 'coordinator', key: 'ticket-create' })).toMatchObject({
    receipt: { state: 'succeeded', result: { id: 'T1' } },
  });
  store.mutate((board, db) => {
    board.workspace!.coordinatorMember = 'PageLead';
    const [reserved] = reservePlan(board, db, ['T1'], lead);
    return bindAttempt(board, startAttempt(board, reserved!, 'test-view', 'test-root'), 'expert-binding');
  }, lease);
  const view = await execute('board', 'observer', {});
  expect(view).toMatchObject({ workspace: { coordinatorMember: 'PageLead' },
    groups: [{ groupId: 'backend', active: [{ cwd: 'test-view', state: 'active' }] }], tickets: [{ id: 'T1' }] });
  expect(JSON.stringify(view)).not.toMatch(/expert-binding|coordinator-session|test-root|authRev|rootIdentity|"phase":"P\d"|"p2":/);
  await execute('group', 'second-group', { action: 'create', name: 'frontend', milestones: ['Integrate paging control'] });
  await execute('group', 'promise', { action: 'revise', groupId: 'backend', planRev: 2, promises: [
    { promiseId: 'PageContract', output: 'contract', consumerGroupIds: ['frontend'], contactDuty: 'T1/work',
      neededAt: 'Start integration', acceptance: 'Stable request fields' },
  ] });
  const teammate = await execute('team_todo', 'default-group', {}, 'expert-binding');
  expect(teammate).toMatchObject({ groups: [{ groupId: 'backend', promises: [{ outstanding: ['frontend'] }] }], duties: [{ id: 'T1' }] });
  expect(await execute('team_todo', 'cross-group', { groupId: 'frontend' })).toMatchObject({
    groups: [{ groupId: 'frontend', milestones: ['Integrate paging control'], incoming: [{ providerGroupId: 'backend', promiseId: 'PageContract' }] }],
  });
  await expect(execute('board_query', 'unauthorized-receipt', { action: 'receipt', attemptId: 'coordinator', key: 'promise' }, 'expert-binding'))
    .rejects.toThrow(/denied/);
  const pending = await execute('ticket', 'verify-create', { action: 'create', spec: { ...spec('frontend', inspect), awaitSnapshot: true } });
  expect(pending).toMatchObject({ id: 'T2' });
  const blockedSnapshot = { id: 'T2', blockers: [{ reason: expect.stringMatching(/snapshot/i) }] };
  expect(await execute('board', 'verify-board', {})).toMatchObject({ ready: [], blockers: [blockedSnapshot] });
  expect(await execute('team_todo', 'verify-todo', { id: 'T2' })).toMatchObject({ coordinator: { ready: [] },
    duties: [{ id: 'T2', wait: blockedSnapshot }] });
});
