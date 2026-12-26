import guidance from '../../prompts/guidance.json';
import { interpolate } from '../resources/prompts.ts';
import actions from '../../prompts/actions.json';
import type { Database } from 'bun:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { inputStage, recordAttemptConsumption, resolveStageRef, type PinnedInput } from './agreements.ts';
import { assertGroupDiscardable, hasVerifiedSuccessor, invalidateStaleGroupEvidence } from './group-checks.ts';
import { assertControlFinishable, assertDiagnosticRevisionEditable, attemptSuperseded, controlEntryBlockers, excludedAlternative, hasCurrentDecision,
  hasVerifiedQualitySuccessors, occupiedDispatchSlots,
} from './control.ts';
import type { Assignment, Board, Report, Spec, Ticket } from './model.ts';
import { relativeResource } from '../storage/control-db.ts';
import { submissionCheckDefinition } from '../collaboration/submission-check.ts';

export interface MilestoneRef { ticketId: string; output?: string; generation?: number }
type MilestoneKind = 'start' | 'accept' | 'observe';
type MilestoneEdge = { [Kind in MilestoneKind]: MilestoneRef & { kind: Kind } }[MilestoneKind];
export type PlanEdge = MilestoneEdge | { kind: 'exclusive'; resource: string };
export interface PlanOutput {
  name: string;
  paths: string[];
  prerequisites?: MilestoneRef[];
  criteria?: string[];
  allowedGroups?: string[];
}
export interface PlanArtifact {
  generation: number;
  sourceHead: string;
  availableTo: string[];
  state: 'available' | 'withdrawn';
}
export interface PlanReview {
  snapshotId: string;
  tree: string;
  producerAttemptIds: readonly string[];
  requiredInputs?: readonly MilestoneRef[];
}
export interface GoalPlanDefinition {
  text: string;
  constraints?: string[];
  exclusions?: string[];
  conditions: { id: string; text: string; required?: boolean; priority?: number; disputed?: boolean }[];
  openIssues?: string[];
}
export interface GoalPlan extends GoalPlanDefinition {
  revision: number;
  conditions: (GoalPlanDefinition['conditions'][number] & { revision: number })[];
}
export interface GroupPromise {
  promiseId: string;
  output: string;
  consumerGroupIds: string[];
  contactDuty: string;
  neededAt: string;
  acceptance: string;
}
export interface GroupDefinition {
  purpose?: string;
  exclusions?: string[];
  covers?: string[];
  required?: boolean;
  integrationOwner?: string;
  criteria?: string[];
  milestones?: string[];
  promises?: GroupPromise[];
  decisions?: string[];
  openIssues?: string[];
}
export type AttemptState = 'reserved' | 'starting' | 'active' | 'draining' | 'unknown' | 'sealed' | 'released' | 'interrupted';
export interface SharedAssignment extends Assignment {
  attemptId: string;
  authRev: number;
  runEpoch: number;
  parentSid: string;
  group: string;
  state: AttemptState;
}
export interface MemberDuty {
  dutyId: string;
  ticketId: string;
  attemptId: string;
  member: string;
  phase: Assignment['phase'];
  joinedSeq: number;
  leftSeq?: number;
  successors?: { ticketId: string; member: string }[];
}
export interface LogicalGroup extends GroupDefinition {
  groupId: string;
  name: string;
  charterRev: number;
  planRev: number;
  source: { branch: string; head: string };
  syncedRev: string;
  head: string;
  workRev: number;
  mountGeneration: number;
  checkpointId?: string;
  view?: { epoch: number; generation: number; cwd: string; rootIdentity: string };
  state: 'planning' | 'active' | 'paused' | 'discarded';
  beforePause?: 'planning' | 'active';
  reason?: string;
  members: MemberDuty[];
  lastScheduled: number;
}
export interface PlanBlocker {
  reason: string;
  reasonGroup?: string;
  blockedBy: string;
  owner: string;
  nextAction: string;
  wakeOn: string;
}
export class PlanError extends Error {
  constructor(message: string, readonly blockers: PlanBlocker[] = []) { super(message); }
}
const key = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const resourceKey = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/;
// Conductor control names and OMP's alphanumeric session-artifact names.
const reservedNames = { main: true, integration: true, coordinator: true, task: true, local: true, blobs: true, changes: true, mcp: true };
const windowsDevice = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/;
const generatedName = /[a-f0-9]{8,}$|\d$/i;
const reservationMs = 120_000;

export function teamMemberName(member: string): string {
  return member.slice(member.lastIndexOf('.') + 1);
}

type NameOwner = LogicalGroup | Ticket;
// null is a coordinator name or a collision; neither can be excluded by a revision.
type TeamNames = Map<string, NameOwner | null>;
export function assertTeamName(board: Board, name: string, except?: NameOwner): void {
  const issue = teamNameIssue(name, teamNames(board), except);
  if (issue) throw new PlanError(issue);
}

function teamNameIssue(name: string, names: TeamNames, except?: NameOwner) {
  if (typeof name !== 'string' || name.length > 32 || !/^[A-Za-z]/.test(name) || /[^A-Za-z0-9]/.test(name)) {
    return 'A team name must start with an ASCII letter and contain at most 32 ASCII letters or digits.';
  }
  const lower = name.toLowerCase();
  if (Object.hasOwn(reservedNames, lower) || windowsDevice.test(lower)) return `Reserved team name: ${name}.`;
  if (generatedName.test(lower)) return `Choose a meaningful team name without a random identifier or counter: ${name}.`;
  const occupant = names.get(lower);
  if (occupant !== undefined && occupant !== except) return `Team name is already occupied: ${name}.`;
}

function teamNames(board: Board): TeamNames {
  const names: TeamNames = new Map();
  const add = (name: string, owner: NameOwner | null) => {
    const key = name.toLowerCase();
    const existing = names.get(key);
    names.set(key, existing === undefined || existing === owner ? owner : null);
  };
  const coordinator = coordinatorMember(board);
  if (coordinator) add(teamMemberName(coordinator), null);
  for (const name of board.workspace?.coordinatorNames ?? []) add(teamMemberName(name), null);
  for (const group of board.groups ?? []) {
    add(group.name, group);
    if (group.groupId !== group.name) add(group.groupId, group);
  }
  for (const ticket of board.tickets) {
    if (ticket.name) add(ticket.name, ticket);
    if (ticket.active) add(teamMemberName(ticket.active.member), ticket);
    for (const entry of ticket.history) if (reachedStartup(entry)) add(teamMemberName(entry.member), ticket);
  }
  return names;
}

function coordinatorMember(board: Board) {
  return board.workspace?.coordinatorMember ?? board.coordinator?.member;
}
function attemptMember(name: string, parent?: string) {
  return parent ? `${parent}.${name}` : name;
}
function reachedStartup(attempt: Assignment) {
  return !!(attempt.sid || attempt.cwd || attempt.state === 'sealed');
}
function retiredAddress(board: Board, ticket: Ticket, name: string, parent = coordinatorMember(board)) {
  const member = attemptMember(name, parent).toLowerCase();
  const sid = board.workspace?.coordinator?.session;
  const local = name.toLowerCase();
  return ticket.history.some(entry => reachedStartup(entry) && (entry.member.toLowerCase() === member ||
    (sid && entry.parentSid === sid && teamMemberName(entry.member).toLowerCase() === local)));
}

function text(input: string, label: string) {
  if (!input.trim()) throw new PlanError(`${label} cannot be empty.`);
  return input.trim();
}
function named(input: string, label: string) {
  if (!key.test(input)) throw new PlanError(`Invalid ${label}: ${input}`);
  return input;
}
function unique<T>(items: T[], label: string) {
  if (new Set(items).size !== items.length) throw new PlanError(`Duplicate ${label}.`);
  return items;
}
function seq(board: Board) { return board.planSeq = (board.planSeq ?? 0) + 1; }
function workspace(board: Board) {
  if (board.closed || !board.workspace?.head) throw new PlanError(guidance.preparePlan);
  return board.workspace;
}
export function logicalGroup(board: Board, id: string): LogicalGroup {
  const group = board.groups?.find(g => g.groupId === id);
  if (!group) throw new PlanError(`Unknown logical group: ${id}`);
  return group;
}
export function planTicket(board: Board, id: string): Ticket {
  const ticket = board.tickets.find(t => t.id === id);
  if (!ticket) throw new PlanError(`Unknown ticket: ${id}`);
  return ticket;
}
function editableGroup(board: Board, id: string, expectedRev: number | undefined) {
  editablePlan(board);
  const group = logicalGroup(board, id);
  if (expectedRev !== group.planRev) throw new PlanError(`Stale group ${id}; expected planRev ${group.planRev}.`);
  if (group.state === 'discarded') throw new PlanError(`Group ${id} was discarded.`);
  return group;
}
function validateCovers(board: Board, covers: string[]) {
  unique(covers, 'goal condition');
  for (const id of covers) if (!board.goalPlan?.conditions.some(c => c.id === id)) {
    throw new PlanError(`Unknown goal condition: ${id}`);
  }
}
function groupDefinition(board: Board, id: string, definition: GroupDefinition): GroupDefinition {
  validateCovers(board, definition.covers ?? []);
  unique(definition.promises?.map(p => named(p.promiseId, 'promise ID')) ?? [], 'promise ID');
  for (const promise of definition.promises ?? []) {
    named(promise.output, 'promised output');
    for (const groupId of unique(promise.consumerGroupIds, 'promise consumer')) {
      if (groupId === id || logicalGroup(board, groupId).state === 'discarded') throw new PlanError(`Invalid consumer ${groupId} for ${promise.promiseId}.`);
    }
    for (const value of [promise.contactDuty, promise.neededAt, promise.acceptance]) text(value, 'Promise responsibility');
  }
  return definition;
}
export function createPlanGroup(board: Board, name: string, definition: GroupDefinition = {}, from?: string, at?: string): LogicalGroup {
  const state = editablePlan(board);
  assertTeamName(board, name);
  const source = from && from !== 'main' && from !== 'integration' ? logicalGroup(board, from) : undefined;
  // A draft checkpoint is not a published version.
  const head = at ?? source?.syncedRev ?? state.head!;
  if (head !== state.head && head !== source?.syncedRev) throw new PlanError(`No published provenance for ${head}.`);
  const group: LogicalGroup = {
    ...groupDefinition(board, name, definition), groupId: name, name, charterRev: 1, planRev: 1,
    source: { branch: source?.groupId ?? 'main', head }, syncedRev: head, head,
    mountGeneration: 1, workRev: 0, state: 'planning', members: [], lastScheduled: 0,
  };
  (board.groups ??= []).push(group);
  return group;
}
export function revisePlanGroup(board: Board, id: string, expectedRev: number | undefined, patch: GroupDefinition, name?: string) {
  const group = editableGroup(board, id, expectedRev);
  if (name !== undefined) assertTeamName(board, name, group);
  const definition: GroupDefinition = {
    purpose: group.purpose, exclusions: group.exclusions, covers: group.covers, required: group.required,
    integrationOwner: group.integrationOwner, criteria: group.criteria, milestones: group.milestones,
    promises: group.promises, decisions: group.decisions, openIssues: group.openIssues, ...patch,
  };
  for (const old of group.promises ?? []) {
    const changed = definition.promises?.find(p => p.promiseId === old.promiseId);
    if ((!changed || changed.output !== old.output || old.consumerGroupIds.some(consumer => !changed.consumerGroupIds.includes(consumer))) &&
      board.tickets.some(t => t.groupId === id && t.planArtifacts?.[old.output]?.availableTo.length)) {
      throw new PlanError(`Replace the consumed promise ${old.promiseId} before removing it.`);
    }
  }
  Object.assign(group, groupDefinition(board, id, definition));
  if (name !== undefined) group.name = name;
  group.planRev++;
  if (name !== undefined || ['purpose', 'exclusions', 'covers', 'required', 'integrationOwner', 'criteria'].some(field => Object.hasOwn(patch, field))) group.charterRev++;
  refreshPlan(board);
  return group;
}
export function pausePlanGroup(board: Board, id: string, expectedRev: number | undefined, paused: boolean) {
  const group = editableGroup(board, id, expectedRev);
  if (paused === (group.state === 'paused')) throw new PlanError(`Group ${id} is already ${paused ? 'paused' : 'resumed'}.`);
  if (paused) {
    group.beforePause = group.state as 'planning' | 'active';
    group.state = 'paused';
  } else {
    group.state = group.beforePause!;
    delete group.beforePause;
  }
  group.planRev++;
  refreshPlan(board);
  return group;
}
export function discardPlanGroup(board: Board, id: string, expectedRev: number | undefined, reason: string, db?: Database) {
  const group = editableGroup(board, id, expectedRev);
  assertGroupDiscardable(board, group, db);
  const affected = board.tickets.filter(t => t.groupId === id && t.status !== 'cancelled' && !(!t.active &&
    (t.status === 'done' || t.status === 'submitted' || Object.values(t.planArtifacts ?? {}).some(a => a.state === 'available'))));
  for (const ticket of affected) canCancel(ticket);
  validatePlan(board, board.tickets, new Set(affected.map(t => t.id)));
  const promise = board.groups?.find(g => g.groupId !== id && g.state !== 'discarded' && g.promises?.some(p => p.consumerGroupIds.includes(id)));
  if (promise) throw new PlanError(`Update incoming commitments from ${promise.groupId} before discarding group ${id}.`);
  group.reason = text(reason, 'Discard reason');
  group.state = 'discarded';
  group.planRev++;
  for (const ticket of affected) markCancelled(ticket, group.reason);
  refreshPlan(board);
  return group;
}
export function reviseGoalPlan(board: Board, expectedRev: number, definition: GoalPlanDefinition): GoalPlan {
  editablePlan(board);
  const previous = board.goalPlan;
  if (expectedRev !== (previous?.revision ?? 0)) throw new PlanError(`Stale goal plan; expected revision ${previous?.revision ?? 0}.`);
  const revision = expectedRev + 1;
  const ids = new Set(unique(definition.conditions.map(c => named(c.id, 'goal condition')), 'goal condition'));
  for (const item of [...(board.groups ?? []), ...board.tickets]) {
    if (item.covers?.some(id => !ids.has(id))) throw new PlanError(guidance.retainConditions);
  }
  for (const old of previous?.conditions ?? []) if (!ids.has(old.id) && old.required !== false) {
    throw new PlanError(`Required condition ${old.id} cannot disappear; record the new requirement explicitly.`);
  }
  const conditions = definition.conditions.map(c => {
    const before = previous?.conditions.find(candidate => candidate.id === c.id);
    const next = { ...c, text: text(c.text, `Condition ${c.id}`) };
    const unchanged = before && next.text === before.text && next.required === before.required && next.disputed === before.disputed && next.priority === before.priority;
    return { ...next, revision: unchanged ? before.revision : revision };
  });
  const plan = { ...definition, text: text(definition.text, 'User goal'), revision, conditions };
  board.goalPlan = plan;
  refreshPlan(board);
  return plan;
}

function pathKey(path: string) { return process.platform === 'win32' ? path.toLowerCase() : path; }
function within(path: string, parent: string) { return path === parent || path.startsWith(`${parent}/`); }
function planPaths(paths: string[]) {
  return [...new Map(paths.map(path => {
    const normalized = relativeResource(path);
    if (normalized.split('/').some(part => part.toLowerCase() === '.git')) throw new PlanError(`Git metadata is not a workspace resource: ${path}`);
    return [pathKey(normalized), normalized] as const;
  })).values()];
}
function ticketDefinition(spec: Spec): Spec {
  const { group, name, title, brief, access, criteria, resources, depends, covers, inputs, outputs, generated, edges, sharedResources,
    integrator, priority, required, decisionRefs, blockedByDecisions, phase, successorOf, submissionCheck } = spec;
  return { group, name, title, brief, access, criteria, resources, depends, covers, inputs, outputs, generated, edges, sharedResources,
    integrator, priority, required, decisionRefs, blockedByDecisions, phase, successorOf, submissionCheck };
}
function normalizeTicket(board: Board, spec: Spec, prior?: Ticket) {
  const group = logicalGroup(board, spec.group ?? '');
  if (group.state === 'discarded') throw new PlanError(`Group ${group.groupId} was discarded.`);
  if (prior && prior.groupId !== group.groupId && hasWorked(prior)) {
    throw new PlanError(`Existing duty ${prior.id} cannot move groups; create a successorOf ticket.`);
  }
  assertTeamName(board, spec.name, prior);
  if (prior && retiredAddress(board, prior, spec.name)) {
    throw new PlanError(`Name ${spec.name} has already been used by this coordinator; revise the ticket with a new name.`);
  }
  if (spec.access !== 'produce' && spec.access !== 'inspect') throw new PlanError(guidance.ticketAccess);
  const resources = planPaths(spec.resources);
  const generated = planPaths(spec.generated ?? []);
  const isProducer = spec.access === 'produce';
  const phase = spec.phase === 'work' ? undefined : spec.phase;
  if (phase !== undefined && phase !== 'review' && phase !== 'verify') throw new PlanError('Invalid candidate evidence protocol.');
  if (isProducer && (!resources.length || phase)) throw new PlanError('Production work requires explicit write resources and cannot await a review snapshot.');
  if (!isProducer && (resources.length || generated.length || spec.outputs?.length)) throw new PlanError('Read-only duties cannot declare production outputs or write resources.');
  const submissionCheck = spec.submissionCheck ?? prior?.submissionCheck;
  let submissionCheckDigest: string | undefined;
  if (submissionCheck !== undefined) {
    if (!isProducer) throw new PlanError('Only production duties can declare a submission check.');
    submissionCheckDigest = submissionCheckDefinition(submissionCheck)?.digest;
    if (!submissionCheckDigest) throw new PlanError(guidance.configureCheck);
    if (prior?.submissionCheck === submissionCheck && prior.submissionCheckDigest !== submissionCheckDigest) {
      throw new PlanError(guidance.restoreCheck);
    }
  }
  const requireScope = (path: string) => {
    if (!resources.some(root => within(pathKey(path), pathKey(root)))) throw new PlanError(`Output ${path} is outside declared write resources.`);
  };
  generated.forEach(requireScope);
  const outputs = spec.outputs?.map(output => {
    named(output.name, 'output name');
    const paths = planPaths(output.paths);
    if (!paths.length) throw new PlanError(`Output ${output.name} must declare a path.`);
    paths.forEach(requireScope);
    for (const id of unique(output.allowedGroups ?? [], 'output consumer')) logicalGroup(board, id);
    return { ...output, paths };
  });
  unique(outputs?.map(output => output.name) ?? [], 'output name');
  const criteria = spec.criteria.map(criterion => text(criterion, 'Acceptance criterion'));
  if (!criteria.length) throw new PlanError('At least one acceptance criterion is required.');
  validateCovers(board, spec.covers ?? []);
  for (const resource of unique(spec.sharedResources ?? [], 'shared resource')) if (!resourceKey.test(resource)) {
    throw new PlanError(`Invalid shared resource: ${resource}`);
  }
  for (const edge of spec.edges ?? []) if (edge.kind === 'exclusive' && !spec.sharedResources?.includes(edge.resource)) {
    throw new PlanError(`Exclusive edge requires a declared shared resource: ${edge.resource}.`);
  }
  return {
    ...ticketDefinition(spec), group: group.groupId, groupId: group.groupId, phase,
    title: text(spec.title, 'Ticket title'), brief: text(spec.brief, 'Duty brief'), criteria, resources, generated, outputs,
    depends: unique(spec.depends, 'legacy dependency'), submissionCheck, submissionCheckDigest,
  };
}

function strongRefs(ticket: Ticket): MilestoneRef[] {
  return [...(ticket.inputs ?? []), ...(ticket.edges?.filter(e => e.kind === 'start' || e.kind === 'accept') ?? []),
    ...(ticket.outputs?.flatMap(o => o.prerequisites ?? []) ?? [])];
}
function outputFor(ticket: Ticket, name: string) { return ticket.outputs?.find(o => o.name === name); }
function outputArtifact(ticket: Ticket, name: string) {
  return ticket.planArtifacts && Object.hasOwn(ticket.planArtifacts, name) ? ticket.planArtifacts[name] : undefined;
}
function outputOwners(tickets: Ticket[]) {
  const owners = new Map<string, Ticket>();
  for (const ticket of tickets) {
    if (ticket.integrator && ticket.integrator !== ticket.id) continue;
    for (const output of ticket.outputs ?? []) {
      const other = owners.get(output.name);
      if (other) throw new PlanError(`Duplicate output ${output.name} claimed by ${other.id} and ${ticket.id}; designate one integrator.`);
      owners.set(output.name, ticket);
    }
  }
  for (const ticket of tickets) {
    if (!ticket.integrator || ticket.integrator === ticket.id) continue;
    for (const output of ticket.outputs ?? []) {
      const owner = owners.get(output.name);
      if (owner?.id !== ticket.integrator || owner.groupId !== ticket.groupId) {
        throw new PlanError(`${ticket.id} requires ${ticket.integrator} as the direct integrator of ${output.name} in ${ticket.groupId}.`);
      }
    }
  }
  return owners;
}
function validateSuccessors(tickets: Ticket[], live: Ticket[]) {
  const assigned = new Map<string, Set<string>>();
  for (const ticket of live) {
    if (!ticket.successorOf) continue;
    const prior = tickets.find(t => t.id === ticket.successorOf);
    if (!prior) throw new PlanError(`Unknown predecessor ${ticket.successorOf}.`);
    const scope = prior.covers?.length ? prior.covers.filter(id => ticket.covers?.includes(id)) : [''];
    if (!scope.length) throw new PlanError(`${ticket.id} does not take over any condition from ${prior.id}.`);
    let taken = assigned.get(prior.id);
    if (!taken) assigned.set(prior.id, taken = new Set());
    for (const id of scope) {
      if (taken.has(id)) throw new PlanError(`${prior.id} already has a successor for ${id || 'its unscoped duty'}.`);
      taken.add(id);
    }
  }
}
interface Link { from: string; kind: string }
function validatePlan(board: Board, tickets: Ticket[], cancelling?: ReadonlySet<string>,
  transfer?: { previous: MilestoneRef; successor: MilestoneRef }) {
  const live = tickets.filter(t => t.status !== 'cancelled' && !t.pendingCancellation && !cancelling?.has(t.id));
  validateSuccessors(tickets, live);
  const byId = new Map(live.map(t => [t.id, t]));
  const owners = outputOwners(live);
  const graph = new Map<string, Link[]>();
  const dep = (to: string, from: string, kind: string) => {
    let list = graph.get(to);
    if (!list) graph.set(to, list = []);
    list.push({ from, kind });
  };
  const start = (t: Ticket) => `${t.id}:start`;
  const done = (t: Ticket) => `${t.id}:done`;
  const outputId = (t: Ticket, name: string) => `${t.id}:output:${name}`;
  const source = (ref: MilestoneRef, consumer: Ticket) => {
    ref = resolveStageRef(board, ref, true);
    if (transfer && ref.generation === undefined && ref.ticketId === transfer.previous.ticketId && ref.output === transfer.previous.output) {
      ref = transfer.successor;
    }
    const target = byId.get(ref.ticketId);
    if (!target) throw new PlanError(`${consumer.id} depends on missing or cancelled ticket ${ref.ticketId}.`);
    if (!ref.output) {
      if (ref.generation !== undefined) throw new PlanError('A generation requires a named output.');
      return done(target);
    }
    const output = outputFor(target, ref.output);
    if (!output || owners.get(ref.output) !== target) throw new PlanError(`Unknown output or non-integrator: ${ref.ticketId}/${ref.output}.`);
    if (target.groupId !== consumer.groupId && !output.allowedGroups?.includes(consumer.groupId!)) {
      throw new PlanError(`Output ${ref.output} is not available to group ${consumer.groupId}.`);
    }
    return outputId(target, ref.output);
  };
  for (const ticket of live) {
    dep(done(ticket), start(ticket), 'finish');
    for (const id of ticket.depends) dep(start(ticket), source({ ticketId: id }, ticket), 'depends');
    for (const input of ticket.inputs ?? []) dep(start(ticket), source(input, ticket), 'input');
    for (const edge of ticket.edges ?? []) {
      if (edge.kind === 'start' || edge.kind === 'accept') dep(edge.kind === 'start' ? start(ticket) : done(ticket), source(edge, ticket), edge.kind);
      else if (edge.kind === 'observe' && !tickets.some(t => t.id === edge.ticketId)) throw new PlanError(`Unknown observed ticket ${edge.ticketId}.`);
    }
    for (const output of ticket.outputs ?? []) {
      if (owners.get(output.name) !== ticket) continue;
      const milestone = outputId(ticket, output.name);
      dep(milestone, start(ticket), 'produce');
      dep(done(ticket), milestone, 'deliver');
      for (const prerequisite of output.prerequisites ?? []) dep(milestone, source(prerequisite, ticket), 'prerequisite');
    }
  }
  const stack = new Map<string, number>();
  const visited = new Set<string>();
  const path: Link[] = [];
  const visit = (node: string) => {
    const position = stack.get(node);
    if (position !== undefined) {
      const chain = [node, ...path.slice(position).map(link => `-[${link.kind}]-> ${link.from}`)].join(' ');
      throw new PlanError(`Strong milestone cycle: ${chain}`, [{ reason: 'Strong milestone cycle', blockedBy: chain,
        owner: 'coordinator', nextAction: actions.reviseDependency, wakeOn: 'plan revised' }]);
    }
    if (visited.has(node)) return;
    stack.set(node, path.length);
    for (const edge of graph.get(node) ?? []) {
      path.push(edge);
      visit(edge.from);
      path.pop();
    }
    stack.delete(node);
    visited.add(node);
  };
  for (const node of graph.keys()) visit(node);
}

export function assertCommitmentTransfer(board: Board, previous: MilestoneRef, successor: MilestoneRef) {
  validatePlan(board, board.tickets, undefined, { previous, successor });
}

function editablePlan(board: Board) {
  const state = workspace(board);
  const blockers = controlEntryBlockers(board).filter(item => item.blockedBy === 'final-verification');
  if (blockers.length) throw new PlanError(blockers[0]!.reason, blockers);
  return state;
}
function updatePlans(board: Board, ...ids: (string | undefined)[]) {
  for (const id of new Set(ids)) if (id) logicalGroup(board, id).planRev++;
  refreshPlan(board);
}
function hasWorked(ticket: Ticket) {
  return ticket.history.some(entry => entry.sid || entry.state === 'sealed') ||
    (ticket.planArtifacts !== undefined && Object.keys(ticket.planArtifacts).length > 0);
}
export function createPlanTicket(board: Board, spec: Spec): Ticket {
  editablePlan(board);
  const normalized = normalizeTicket(board, spec);
  const ticket: Ticket = { ...normalized, id: `T${board.tickets.length + 1}`, version: 1, failures: 0, status: 'pending', history: [] };
  let predecessor: Ticket | undefined;
  if (spec.successorOf) {
    predecessor = planTicket(board, spec.successorOf);
    if (predecessor.active || predecessor.pendingCancellation || !hasWorked(predecessor)) {
      throw new PlanError(interpolate(guidance.closePredecessor, { ticketId: String(predecessor.id) }));
    }
  }
  validatePlan(board, [...board.tickets, ticket]);
  board.tickets.push(ticket);
  updatePlans(board, ticket.groupId, predecessor?.groupId);
  return ticket;
}
function editableTicket(board: Board, id: string, expectedRev: number | undefined) {
  editablePlan(board);
  const ticket = planTicket(board, id);
  if (expectedRev !== ticket.version) throw new PlanError(`Stale ticket ${id}; expected version ${ticket.version}.`);
  if (ticket.active || ticket.status === 'cancelled') throw new PlanError(`Ticket ${id} has active authority or was cancelled.`);
  if (ticket.pendingCancellation) throw new PlanError(`Ticket ${id} has an unresolved draft cancellation.`);
  return ticket;
}
export function revisePlanTicket(board: Board, id: string, expectedRev: number | undefined, spec: Spec): Ticket {
  const prior = editableTicket(board, id, expectedRev);
  assertDiagnosticRevisionEditable(board, id);
  const normalized = normalizeTicket(board, spec, prior);
  const nameOnly = normalized.name !== prior.name && isDeepStrictEqual(ticketDefinition(normalized), {
    ...ticketDefinition(prior), name: normalized.name, phase: prior.phase === 'work' ? undefined : prior.phase, generated: prior.generated ?? [],
  });
  if (prior.status === 'done' || prior.status === 'submitted' ||
      (!nameOnly && Object.values(prior.planArtifacts ?? {}).some(a => a.state === 'available'))) {
    throw new PlanError(interpolate(guidance.preserveOutputs, { id: String(id) }));
  }
  if (prior.successorOf !== spec.successorOf) throw new PlanError(`A revision cannot transfer the history of ${id}.`);
  const next: Ticket = { ...normalized, id, history: prior.history, version: prior.version + 1, failures: prior.failures, status: 'pending',
    planArtifacts: prior.planArtifacts, readySeq: prior.readySeq };
  validatePlan(board, board.tickets.map(t => t === prior ? next : t));
  board.tickets[board.tickets.indexOf(prior)] = next;
  updatePlans(board, prior.groupId, next.groupId);
  return next;
}
function canCancel(ticket: Ticket) {
  if (ticket.active || ticket.pendingCancellation || ticket.status === 'done' || ticket.status === 'submitted' ||
      Object.values(ticket.planArtifacts ?? {}).some(a => a.state === 'available')) {
    throw new PlanError(`Cannot cancel active, submitted, or published work: ${ticket.id}.`);
  }
}
function markCancelled(ticket: Ticket, reason: string) {
  ticket.status = 'cancelled';
  ticket.reason = reason;
  ticket.version++;
  delete ticket.readySeq;
}
export function assertPlanTicketCancellable(board: Board, id: string, expectedRev: number | undefined) {
  const ticket = editableTicket(board, id, expectedRev);
  canCancel(ticket);
  validatePlan(board, board.tickets, new Set([id]));
  return ticket;
}
export function cancelPlanTicket(board: Board, id: string, expectedRev: number | undefined, reason: string) {
  const ticket = assertPlanTicketCancellable(board, id, expectedRev);
  markCancelled(ticket, text(reason, 'Cancellation reason'));
  updatePlans(board, ticket.groupId);
  return ticket;
}
export function unblockPlanTicket(board: Board, id: string, expectedRev: number | undefined, reason: string) {
  const ticket = editableTicket(board, id, expectedRev);
  assertDiagnosticRevisionEditable(board, id);
  if (ticket.status !== 'blocked') throw new PlanError(`Ticket ${id} is not blocked.`);
  const blockers = startBlockers(board, ticket, undefined, false);
  if (blockers.length) throw new PlanError(`Ticket ${id} is still blocked.`, blockers);
  board.decisions.push(`Unblock ${id}: ${text(reason, 'Evidence that the blocker was resolved')}`);
  delete ticket.reason;
  ticket.status = 'pending';
  ticket.version++;
  refreshPlan(board);
  return ticket;
}

function blocker(reason: string, blockedBy: string, owner: string, nextAction: string, wakeOn: string): PlanBlocker {
  return { reason, blockedBy, owner, nextAction, wakeOn };
}
function dependencyBlocker(board: Board, ticket: Ticket, ref: PinnedInput): PlanBlocker | undefined {
  ref = resolveStageRef(board, ref);
  const provider = board.tickets.find(t => t.id === ref.ticketId);
  if (inputStage(board, ticket.groupId!, ref)) return;
  if (!ref.output && ref.producerAttemptId && provider?.status === 'done') {
    return blocker('The prerequisite completion no longer matches this attempt’s input.', ref.ticketId,
      provider.groupId ?? 'coordinator', actions.restartPrerequisite, 'new attempt');
  }
  const subject = [ref.ticketId, ref.output, ref.generation].filter(x => x !== undefined).join('/');
  return blocker(ref.output ? 'Required output is absent, withdrawn, or not synced to this group.' : 'Prerequisite ticket has not completed.',
    subject, provider?.active ? teamMemberName(provider.active.member) : provider?.groupId ?? 'coordinator',
    ref.output ? actions.syncGeneration : actions.verifyPrerequisite,
    ref.output ? 'artifact available' : 'ticket settled');
}
export function planStageBlocker(ticket: Pick<Ticket, 'phase' | 'review'>): PlanBlocker | undefined {
  if (!ticket.phase || ticket.phase === 'work' || ticket.review) return;
  return blocker(`Independent ${ticket.phase} requires a verified read-only candidate snapshot, not a live branch view.`,
    'candidate-snapshot', 'coordinator', actions.pinReview, 'candidate snapshot pinned');
}
function startingInputs(ticket: Ticket) {
  return [...(ticket.inputs ?? []), ...(ticket.edges?.filter(edge => edge.kind === 'start') ?? []), ...(ticket.review?.requiredInputs ?? [])];
}
function pinInput(versions: PinnedInput[], pin: PinnedInput) {
  if (!versions.some(ref => ref.ticketId === pin.ticketId && ref.output === pin.output && ref.generation === pin.generation &&
    ref.ticketVersion === pin.ticketVersion && ref.producerAttemptId === pin.producerAttemptId)) versions.push(pin);
}
function startBlockers(board: Board, ticket: Ticket, names?: TeamNames, checkManual = true,
  parent = coordinatorMember(board)): PlanBlocker[] {
  const blockers = controlEntryBlockers(board, ticket);
  const group = logicalGroup(board, ticket.groupId!);
  const stage = planStageBlocker(ticket);
  if (stage) blockers.push(stage);
  if (board.paused || group.state === 'paused' || group.state === 'discarded') {
    blockers.push(blocker('Scheduling is paused or the group was discarded.', group.groupId, 'coordinator', actions.resumeScope, 'group resumed'));
  }
  if (checkManual && ticket.status === 'blocked') {
    const manual = blocker(ticket.reason ?? 'Ticket was blocked by its last attempt.', ticket.id, group.groupId,
      actions.unblock, 'ticket unblocked');
    manual.reasonGroup = group.groupId;
    blockers.push(manual);
  }
  if (ticket.access === 'produce') {
    for (const id of ticket.covers ?? []) if (board.goalPlan?.conditions.some(c => c.id === id && c.disputed)) {
      blockers.push(blocker('A required product decision is unresolved.', id, 'coordinator', actions.resolveCondition, 'goal plan revised'));
    }
    for (const index of ticket.blockedByDecisions ?? []) if (!hasCurrentDecision(board, index)) {
      blockers.push(blocker('A declared decision is unresolved.', index, 'coordinator', actions.recordDecision, 'decision recorded'));
    }
  }
  if (names) {
    const issue = teamNameIssue(ticket.name, names, ticket) ??
      (retiredAddress(board, ticket, ticket.name, parent) ? `Name ${ticket.name} has already been used by this coordinator.` : undefined);
    if (issue) blockers.push(blocker(issue, ticket.id, 'coordinator', 'Revise this ticket with a new expert name.', 'ticket renamed'));
    else if (ticket.history.length && hasVerifiedSuccessor(board, ticket)) {
      blockers.push(blocker('A successor has verified this duty.', ticket.id, 'coordinator',
        'Continue the verified successor instead of relaunching this duty.', 'successor evidence changed'));
    }
  }
  for (const ticketId of ticket.depends) {
    const missing = dependencyBlocker(board, ticket, { ticketId });
    if (missing) blockers.push(missing);
  }
  for (const ref of startingInputs(ticket)) {
    const missing = dependencyBlocker(board, ticket, ref);
    if (missing) blockers.push(missing);
  }
  return blockers;
}
function staleInputBlockers(board: Board, ticket: Ticket, attempt: Assignment) {
  const blockers: PlanBlocker[] = [];
  if (attemptSuperseded(board, ticket, attempt)) blockers.push(blocker('This attempt predates a change to its authority.',
    ticket.id, 'coordinator', actions.replaceAttempt, 'new attempt'));
  for (const condition of board.goalPlan?.conditions ?? []) if (ticket.covers?.includes(condition.id) &&
    attempt.conditionRevisions?.[condition.id] !== condition.revision) {
    blockers.push(blocker('The attempt is pinned to an older goal condition.', condition.id, 'coordinator',
      actions.reservePlan, 'new attempt'));
  }
  for (const input of attempt.inputVersions ?? []) {
    const missing = dependencyBlocker(board, ticket, input);
    if (missing) blockers.push(missing);
  }
  return blockers;
}
function acceptBlockers(board: Board, ticket: Ticket) {
  const refs = [...(ticket.edges?.filter(e => e.kind === 'accept') ?? []),
    ...(ticket.outputs ?? []).map(output => ({ ticketId: ticket.integrator ?? ticket.id, output: output.name }))];
  return refs.flatMap(ref => {
    const missing = dependencyBlocker(board, ticket, ref);
    return missing ? [missing] : [];
  });
}
function attemptBlockers(board: Board, ticket: Ticket, attempt: Assignment) {
  return [...startBlockers(board, ticket, undefined, false), ...staleInputBlockers(board, ticket, attempt)];
}
function acceptanceBlockers(board: Board, ticket: Ticket) {
  const submission = ticket.history.at(-1);
  if (submission?.state !== 'sealed' || submission.version !== ticket.version || submission.report?.outcome !== 'submit') {
    return [blocker('No sealed evidence for the current ticket revision.', ticket.id, ticket.groupId!,
      actions.verifyDuty, 'new attempt')];
  }
  return [...attemptBlockers(board, ticket, submission), ...acceptBlockers(board, ticket)];
}
function settleInspections(board: Board) {
  const pending = new Map<string, Ticket>();
  for (const ticket of board.tickets) {
    if (ticket.status === 'submitted' && ticket.access === 'inspect') pending.set(ticket.id, ticket);
  }
  // Visit pending acceptance prerequisites first; the plan's milestone graph is acyclic.
  const settle = (ticket: Ticket) => {
    pending.delete(ticket.id);
    for (const edge of ticket.edges ?? []) if (edge.kind === 'accept' && !edge.output) {
      const upstream = pending.get(edge.ticketId);
      if (upstream) settle(upstream);
    }
    if (!acceptanceBlockers(board, ticket).length) {
      pinAcceptedInputs(board, ticket);
      ticket.status = 'done';
    }
  };
  for (const ticket of pending.values()) settle(ticket);
}
function expiredReservation(ticket: Ticket, now: number) {
  return ticket.active?.state === 'reserved' && (ticket.active.reservedUntil ?? Infinity) <= now;
}
function isReadyCandidate(ticket: Ticket, now: number) {
  return expiredReservation(ticket, now) ||
    (!ticket.active && (ticket.status === 'ready' || ticket.status === 'pending' || ticket.status === 'rework'));
}
export function refreshPlan(board: Board, now = Date.now()) {
  for (;;) {
    let changed = invalidateStaleGroupEvidence(board);
    for (const ticket of board.tickets) {
      if (ticket.status !== 'done' && ticket.status !== 'submitted') continue;
      const submission = ticket.history.at(-1);
      if (!submission || submission.report?.outcome !== 'submit') continue;
      const stale = staleInputBlockers(board, ticket, submission)[0] ??
        (ticket.status === 'done' ? acceptBlockers(board, ticket)[0] : undefined);
      if (!stale) continue;
      ticket.status = 'rework';
      ticket.reason = stale.reason;
      delete ticket.readySeq;
      changed = true;
    }
    if (!changed) break;
  }
  settleInspections(board);
  let names: TeamNames | undefined;
  for (const ticket of board.tickets) {
    if (ticket.active?.state === 'reserved' && (expiredReservation(ticket, now) || attemptBlockers(board, ticket, ticket.active).length)) {
      releaseAttempt(board, ticket, ticket.active as SharedAssignment, 'released',
        expiredReservation(ticket, now) ? 'Reservation expired before launch.' : 'Reservation invalidated by a planning change.');
      ticket.status = 'pending';
    }
    if (!isReadyCandidate(ticket, now)) continue;
    const ready = !startBlockers(board, ticket, names ??= teamNames(board), false).length;
    if (ready) {
      ticket.status = 'ready';
      ticket.readySeq ??= seq(board);
    } else {
      ticket.status = 'pending';
      delete ticket.readySeq;
    }
  }
}

function coverageProjection(board: Board, provisionalReviewTicketId?: string) {
  return (board.goalPlan?.conditions ?? []).map(condition => {
    const groups = (board.groups ?? []).filter(g => g.state !== 'discarded' && !excludedAlternative(board, g.groupId) && g.covers?.includes(condition.id));
    const ids = new Set(groups.map(g => g.groupId));
    const tickets = board.tickets.filter(t => t.status !== 'cancelled' && t.covers?.includes(condition.id));
    const required = tickets.filter(t => t.required !== false && ids.has(t.groupId!));
    const replaced = new Set<string>();
    for (const ticket of required) if (ticket.successorOf && ticket.id !== provisionalReviewTicketId) replaced.add(ticket.successorOf);
    const responsible = new Set<string>();
    let complete = true;
    for (const ticket of required) {
      if (replaced.has(ticket.id)) continue;
      responsible.add(ticket.id);
      complete &&= ticket.id === provisionalReviewTicketId || ticket.status === 'done' && ticket.history.some(entry =>
        entry.conditionRevisions?.[condition.id] === condition.revision && entry.report?.outcome === 'submit' &&
        !attemptSuperseded(board, ticket, entry));
    }
    const state = condition.disputed ? 'disputed' : !responsible.size ? 'uncovered' : complete ? 'complete' : 'planned';
    return { ...condition, state, groups: [...ids], tickets: tickets.map(t => ({ id: t.id, groupId: t.groupId,
      version: t.version, name: t.name, criteria: t.criteria, status: t.status,
      responsible: responsible.has(t.id), superseded: replaced.has(t.id) })) };
  });
}
export function planCoverage(board: Board) {
  return coverageProjection(board);
}
export function assertPlanFinishable(board: Board, provisionalReviewTicketId?: string) {
  assertControlFinishable(board);
  if (!board.goalPlan) throw new PlanError(guidance.goalConditions);
  if (provisionalReviewTicketId) {
    const review = planTicket(board, provisionalReviewTicketId);
    if (!board.workspace || review.access !== 'inspect' || (review.phase !== 'verify' && review.phase !== 'review') ||
      review.active || !['pending', 'ready', 'rework'].includes(review.status) || excludedAlternative(board, review.groupId)) {
      throw new PlanError('Provisional freeze requires an unstarted independent review duty.');
    }
  }
  const coverage = coverageProjection(board, provisionalReviewTicketId);
  const blockers = coverage.filter(c => c.required !== false && c.state !== 'complete').map(c =>
    blocker(`Goal condition is ${c.state}.`, c.id, c.groups.join(', ') || 'coordinator', actions.completeCoverage, 'coverage evidence recorded'));
  for (const ticket of board.tickets) {
    if (ticket.id === provisionalReviewTicketId) continue;
    if (!ticket.active && (ticket.required === false || ticket.status === 'done' || ticket.status === 'cancelled' ||
        excludedAlternative(board, ticket.groupId) || hasVerifiedQualitySuccessors(board, ticket) ||
        hasVerifiedSuccessor(board, ticket))) continue;
    // A retained read-only submission is history once verified successors cover its entire duty.
    if (!ticket.active && ticket.access === 'inspect' && ticket.status === 'submitted' && ticket.covers?.length &&
        ticket.covers.every(id => coverage.some(c => c.id === id && c.state === 'complete' && c.tickets.some(t => t.id === ticket.id && t.superseded)))) continue;
    blockers.push(blocker(`Ticket is ${ticket.status}.`, ticket.id, ticket.active ? teamMemberName(ticket.active.member) : ticket.groupId!,
      actions.settleDuty, 'ticket settled'));
  }
  if (blockers.length) throw new PlanError('The plan cannot be closed.', blockers);
}
export function readyPlan(board: Board, limit = Infinity, eligible?: (ticket: Ticket) => boolean) {
  const byGroup = new Map((board.groups ?? []).map(g => [g.groupId, g.lastScheduled]));
  const requiredPrerequisites = new Set<string>();
  for (const ticket of board.tickets) {
    if (ticket.required !== false && ticket.status !== 'cancelled' && ticket.status !== 'done' && !excludedAlternative(board, ticket.groupId)) {
      for (const id of ticket.depends) if (dependencyBlocker(board, ticket, { ticketId: id })) requiredPrerequisites.add(id);
      for (const ref of strongRefs(ticket)) if (dependencyBlocker(board, ticket, ref)) requiredPrerequisites.add(ref.ticketId);
    }
  }
  const tier = (t: Ticket) => requiredPrerequisites.has(t.id) ? 0 : t.required !== false ? 1 : 2;
  const conditionPriority = new Map(board.goalPlan?.conditions.map(c => [c.id, c.priority ?? 0]));
  const priority = (ticket: Ticket) => {
    if (ticket.priority !== undefined) return ticket.priority;
    let value = 0;
    for (const id of ticket.covers ?? []) value = Math.max(value, conditionPriority.get(id) ?? 0);
    return value;
  };
  const order = (a: Ticket, b: Ticket) => (a.readySeq ?? Infinity) - (b.readySeq ?? Infinity) ||
    Number(a.id.slice(1)) - Number(b.id.slice(1));
  const now = Date.now();
  let names: TeamNames | undefined;
  const ready = board.tickets.filter(t => isReadyCandidate(t, now) && (!eligible || eligible(t)) &&
    !startBlockers(board, t, names ??= teamNames(board)).length)
    .map(t => ({ ticket: t, tier: tier(t), priority: priority(t) }));
  ready.sort((a, b) => a.tier - b.tier || b.priority - a.priority || order(a.ticket, b.ticket));
  const chosen: Ticket[] = [];
  for (let i = 0; i < ready.length && chosen.length < limit;) {
    const { tier, priority } = ready[i]!;
    const queues = new Map<string, { groupId: string; entries: Ticket[]; cursor: number }>();
    do {
      const ticket = ready[i++]!.ticket;
      let queue = queues.get(ticket.groupId!);
      if (!queue) queues.set(ticket.groupId!, queue = { groupId: ticket.groupId!, entries: [], cursor: 0 });
      queue.entries.push(ticket);
    } while (i < ready.length && ready[i]!.tier === tier && ready[i]!.priority === priority);
    const rotation = [...queues.values()].sort((a, b) =>
      (byGroup.get(a.groupId) ?? 0) - (byGroup.get(b.groupId) ?? 0) || order(a.entries[0]!, b.entries[0]!));
    for (let j = 0; j < rotation.length && chosen.length < limit; j++) {
      const queue = rotation[j]!;
      chosen.push(queue.entries[queue.cursor++]!);
      byGroup.set(queue.groupId, (board.planSeq ?? 0) + chosen.length);
      if (queue.cursor < queue.entries.length) rotation.push(queue);
    }
  }
  return chosen;
}

export type CloseOutcome = 'submit' | 'blocked' | 'interrupt' | 'refused' | 'unknown' | 'missing-handoff';
export function reservePlan(board: Board, _db: Database, ids: string[], parentSid: string, parentMember?: string,
  capacity?: number): SharedAssignment[] {
  const state = workspace(board);
  if (!parentSid || state.coordinator?.session !== parentSid || !ids.length) {
    throw new PlanError('Only the current coordinator may reserve a nonempty ticket batch.');
  }
  unique(ids, 'selected ticket');
  const now = Date.now();
  if (capacity !== undefined &&
      (!Number.isSafeInteger(capacity) || ids.length > capacity - occupiedDispatchSlots(board, now))) {
    throw new PlanError('There are not enough free native dispatch slots for this batch.');
  }
  const currentParent = coordinatorMember(board);
  if (parentMember && currentParent && parentMember !== currentParent) {
    throw new PlanError('The native parent is not the current coordinator.');
  }
  const parent = parentMember ?? currentParent;
  const tickets = ids.map(id => planTicket(board, id));
  const names = teamNames(board);
  for (const ticket of tickets) {
    if (!isReadyCandidate(ticket, now)) throw new PlanError(`Ticket ${ticket.id} is not dispatchable (${ticket.active?.state ?? ticket.status}).`);
    const blockers = startBlockers(board, ticket, names, true, parent);
    if (blockers.length) throw new PlanError(`Ticket ${ticket.id} is blocked.`, blockers);
  }
  return tickets.map(ticket => {
    if (expiredReservation(ticket, now)) {
      releaseAttempt(board, ticket, ticket.active as SharedAssignment, 'released', 'Reservation expired before launch.');
    }
    const group = logicalGroup(board, ticket.groupId!);
    const phase = ticket.phase ?? 'work';
    const member = attemptMember(ticket.name, parent);
    const generation = ticket.review ? 0 : group.mountGeneration;
    const conditionRevisions = Object.fromEntries((board.goalPlan?.conditions ?? []).filter(c => ticket.covers?.includes(c.id)).map(c => [c.id, c.revision]));
    const inputVersions: PinnedInput[] = [];
    for (const ticketId of ticket.depends) {
      pinInput(inputVersions, inputStage(board, group.groupId, { ticketId })!);
    }
    for (const ref of startingInputs(ticket)) {
      pinInput(inputVersions, inputStage(board, group.groupId, ref)!);
    }
    const attempt: SharedAssignment = { id: ticket.id, member, group: group.groupId, generation, version: ticket.version, role: 'task',
      parentSid, session: parentSid, phase, conditionRevisions, inputVersions,
      controlRevision: board.control?.revision ?? 0, review: ticket.review,
      attemptId: crypto.randomUUID(), authRev: ticket.history.length + 1, runEpoch: state.runEpoch, state: 'reserved', reservedUntil: now + reservationMs };
    ticket.active = attempt;
    ticket.status = phase === 'review' ? 'reviewing' : phase === 'verify' ? 'verifying' : 'running';
    delete ticket.reason;
    delete ticket.readySeq;
    if (group.state === 'planning') group.state = 'active';
    const joinedSeq = group.lastScheduled = seq(board);
    const duty = { dutyId: `${ticket.id}/${phase}`, ticketId: ticket.id, attemptId: attempt.attemptId, member, phase, joinedSeq };
    group.members.push(duty);
    const predecessor = ticket.history.at(-1) ?? (ticket.successorOf ? planTicket(board, ticket.successorOf).history.at(-1) : undefined);
    if (predecessor?.group) {
      const previous = logicalGroup(board, predecessor.group).members.find(m => m.attemptId === predecessor.attemptId);
      if (previous) (previous.successors ??= []).push({ ticketId: ticket.id, member });
    }
    return { ...attempt };
  });
}
function currentAttempt(board: Board, claim: Assignment) {
  const state = workspace(board);
  const ticket = planTicket(board, claim.id);
  const attempt = ticket.active as SharedAssignment | undefined;
  if (!claim.attemptId || !attempt || claim.attemptId !== attempt.attemptId || claim.member !== attempt.member ||
    claim.authRev !== attempt.authRev || claim.runEpoch !== state.runEpoch || claim.runEpoch !== attempt.runEpoch ||
    claim.group !== attempt.group || claim.parentSid !== attempt.parentSid || claim.version !== attempt.version ||
    claim.generation !== attempt.generation) throw new PlanError('The attempt is stale, closed, or belongs to a different session.');
  const group = logicalGroup(board, attempt.group);
  if (attempt.generation !== (attempt.review ? 0 : group.mountGeneration)) throw new PlanError('The mount generation has changed.');
  return { ticket, attempt, group };
}
function checkEntry(board: Board, ticket: Ticket, group: LogicalGroup, attempt: SharedAssignment) {
  const blockers = attemptBlockers(board, ticket, attempt);
  if (blockers.length || group.state !== 'active') throw new PlanError(`Group ${group.groupId} or ticket ${ticket.id} cannot execute.`, blockers);
}
export function startAttempt(board: Board, claim: Assignment, cwd: string, rootIdentity: string): SharedAssignment {
  const { ticket, attempt, group } = currentAttempt(board, claim);
  if (attempt.state !== 'reserved' || expiredReservation(ticket, Date.now()) || !cwd || !rootIdentity) {
    throw new PlanError('Only an unused, unexpired reservation can start with a verified workspace root.');
  }
  checkEntry(board, ticket, group, attempt);
  if (!attempt.review) {
    const view = group.view;
    if (view?.epoch === attempt.runEpoch && view.generation === attempt.generation) {
      if (view.cwd !== cwd || view.rootIdentity !== rootIdentity) throw new PlanError('This group generation already has a different workspace root.');
    } else {
      group.view = { epoch: attempt.runEpoch, generation: group.mountGeneration, cwd, rootIdentity };
    }
  }
  attempt.state = 'starting';
  attempt.cwd = cwd;
  attempt.rootIdentity = rootIdentity;
  return { ...attempt };
}
export function bindAttempt(board: Board, claim: Assignment, sid: string): SharedAssignment {
  const { ticket, attempt, group } = currentAttempt(board, claim);
  if ((attempt.state !== 'starting' && attempt.state !== 'unknown') || claim.rootIdentity !== attempt.rootIdentity || claim.cwd !== attempt.cwd || !sid ||
    sid === attempt.parentSid || board.tickets.some(t => t.active?.sid === sid || t.history.some(h => h.sid === sid))) {
    throw new PlanError('Session already used or workspace reservation not claimable.');
  }
  checkEntry(board, ticket, group, attempt);
  attempt.state = 'active';
  attempt.sid = sid;
  recordAttemptConsumption(board, attempt);
  return { ...attempt };
}
export function requireActiveAttempt(board: Board, claim: Assignment, sid: string, write = false): SharedAssignment {
  const { ticket, attempt, group } = currentAttempt(board, claim);
  if (attempt.state !== 'active' || !sid || sid !== attempt.sid || claim.rootIdentity !== attempt.rootIdentity || claim.cwd !== attempt.cwd) {
    throw new PlanError('Only the bound session may use this workspace authorization.');
  }
  if (write) {
    checkEntry(board, ticket, group, attempt);
    if (ticket.access !== 'produce' || attempt.phase !== 'work') throw new PlanError('This workspace duty is read-only.');
  }
  return { ...attempt };
}
function releaseAttempt(board: Board, ticket: Ticket, attempt: SharedAssignment, state: AttemptState, reason?: string, report?: Report) {
  const group = logicalGroup(board, attempt.group);
  const duty = group.members.find(m => m.attemptId === attempt.attemptId)!;
  duty.leftSeq = seq(board);
  ticket.history.push({ ...attempt, state, reason, report });
  delete ticket.active;
}

/** Bind a host-verified immutable candidate to this idle read-only duty. */
export function pinPlanReview(board: Board, request: PlanReview & { ticketId: string }) {
  workspace(board);
  const { ticketId, ...review } = request;
  const ticket = planTicket(board, ticketId);
  if (ticket.access !== 'inspect' || !ticket.phase || ticket.phase === 'work' || ticket.active ||
      ticket.status === 'done' || ticket.status === 'cancelled' || !review.snapshotId.trim() || !review.tree.trim()) {
    throw new PlanError('Pin a verified snapshot to an idle review or verification duty.');
  }
  for (const ref of review.requiredInputs ?? []) {
    const declaredInput = (input: MilestoneRef) => {
      const resolved = resolveStageRef(board, input);
      return resolved.ticketId === ref.ticketId && resolved.output === ref.output;
    };
    if (!(ticket.inputs?.some(declaredInput) || ticket.edges?.some(edge => edge.kind === 'start' && declaredInput(edge)))) {
      throw new PlanError(guidance.declareInputs);
    }
  }
  for (const id of review.producerAttemptIds) if (!board.tickets.some(t =>
    t.access === 'produce' && (t.active?.attemptId === id || t.history.some(entry => entry.attemptId === id)))) {
    throw new PlanError('The candidate has an unknown producer attempt.');
  }
  if (ticket.status === 'blocked' && ticket.review?.snapshotId === review.snapshotId) {
    throw new PlanError('Pin a new verified candidate after a failed review.');
  }
  ticket.review = review;
  if (ticket.status === 'submitted' || ticket.status === 'blocked') ticket.status = 'rework';
  refreshPlan(board);
  return ticket;
}

function sealAttempt(board: Board, ticket: Ticket, attempt: SharedAssignment, summary?: string, evidence: string[] = []) {
  if (!summary?.trim() || !evidence.some(item => item.trim())) throw new PlanError('Submitting requires a summary and evidence.');
  releaseAttempt(board, ticket, attempt, 'sealed', undefined, { outcome: 'submit', summary, evidence });
  if (attemptSuperseded(board, ticket, attempt)) {
    ticket.status = 'rework';
    ticket.reason = 'The verified receipt is retained, but the attempt no longer matches the current plan.';
  } else {
    ticket.status = 'submitted';
    delete ticket.reason;
  }
}

/** Receipt settlement only: call after the protected batch's issued writes have all been verified. */
export function settlePublishedAttempt(board: Board, claim: SharedAssignment, summary: string, evidence: string[]) {
  const { ticket, attempt } = currentAttempt(board, claim);
  if (!board.workspace || board.publicationPending?.state !== 'applying' || ticket.access !== 'produce') {
    throw new PlanError('A verified in-flight production receipt is required.');
  }
  requireActiveAttempt(board, claim, claim.sid ?? '');
  sealAttempt(board, ticket, attempt, summary, evidence);
  refreshPlan(board);
  return ticket;
}

/** Only the bound reviewer and the verified candidate's evidence protocol may settle this result. */
export function settlePlanReview(board: Board, claim: SharedAssignment, verdict: 'pass' | 'reject' | 'blocked', summary: string, evidence: string[]) {
  const { ticket, attempt, group } = currentAttempt(board, claim);
  requireActiveAttempt(board, claim, claim.sid ?? '');
  if (!attempt.review || !attempt.sid || !summary.trim() || !evidence.some(item => item.trim())) {
    throw new PlanError('A pinned review and concrete evidence are required.');
  }
  checkEntry(board, ticket, group, attempt);
  const producers = new Set(attempt.review.producerAttemptIds);
  for (const duty of board.tickets) {
    const active = duty.active;
    if (active?.attemptId && producers.has(active.attemptId) && (active.member === attempt.member || active.sid === attempt.sid) ||
      duty.history.some(entry => entry.attemptId && producers.has(entry.attemptId) && (entry.member === attempt.member || entry.sid === attempt.sid))) {
      throw new PlanError('NO_REVIEWER: a contributing session cannot independently review this candidate.');
    }
  }
  if (verdict === 'pass') sealAttempt(board, ticket, attempt, summary, evidence);
  else {
    releaseAttempt(board, ticket, attempt, 'sealed', summary, { outcome: verdict, summary, evidence });
    ticket.status = 'blocked';
    ticket.reason = summary;
  }
  refreshPlan(board);
  return ticket;
}

function pinAcceptedInputs(board: Board, ticket: Ticket) {
  if (!board.workspace) return;
  const submission = ticket.history.at(-1) as SharedAssignment;
  for (const edge of ticket.edges ?? []) if (edge.kind === 'accept') {
    pinInput(submission.inputVersions ??= [], inputStage(board, ticket.groupId!, edge)!);
  }
  recordAttemptConsumption(board, submission);
}

/** The caller has independently verified this attempt's business conditions. */
export function acceptProductionEvidence(board: Board, ticketId: string) {
  const ticket = planTicket(board, ticketId);
  if (!board.workspace || ticket.access !== 'produce' || ticket.status !== 'submitted') {
    throw new PlanError(`No sealed production evidence is ready to accept for ${ticketId}.`);
  }
  const blockers = acceptanceBlockers(board, ticket);
  if (blockers.length) throw new PlanError(`Production evidence for ${ticketId} is not current.`, blockers);
  pinAcceptedInputs(board, ticket);
  ticket.status = 'done';
  refreshPlan(board);
  return ticket;
}
export function closeAttempt(board: Board, claim: Assignment, outcome: CloseOutcome, reason?: string, evidence: string[] = []): Ticket {
  const { ticket, attempt } = currentAttempt(board, claim);
  if (claim.sid && claim.sid !== attempt.sid) throw new PlanError('The completion does not belong to the bound session.');
  if (outcome === 'unknown') {
    if (attempt.state !== 'starting' && attempt.state !== 'unknown') throw new PlanError('Only a pending dispatch may have unknown startup.');
    attempt.state = 'unknown';
    ticket.reason = reason ?? 'START_UNKNOWN';
    return ticket;
  }
  if (outcome === 'refused' && attempt.sid) throw new PlanError('Cannot release a launched session as an unstarted reservation.');
  if (outcome === 'submit') {
    if (attempt.review) throw new PlanError('A pinned review requires the verified independent verdict protocol.');
    requireActiveAttempt(board, claim, claim.sid ?? '', ticket.access === 'produce');
    checkEntry(board, ticket, logicalGroup(board, attempt.group), attempt);
    sealAttempt(board, ticket, attempt, reason, evidence);
  } else {
    const summary = reason ?? (outcome === 'missing-handoff' ? 'MISSING_HANDOFF' : outcome);
    const blocked = outcome !== 'refused';
    releaseAttempt(board, ticket, attempt, blocked ? 'interrupted' : 'released', summary,
      outcome === 'blocked' ? { outcome: 'blocked', summary, evidence } : undefined);
    ticket.status = attemptSuperseded(board, ticket, attempt) ? 'rework' : blocked ? 'blocked' : 'pending';
    if (blocked) ticket.reason = summary;
    else delete ticket.reason;
    const freeze = board.freeze;
    // Release the freeze's editing barrier so a consumed reviewer name can be replaced and repinned.
    if (reachedStartup(attempt) && freeze?.state === 'verifying' && freeze.review?.ticketId === ticket.id &&
        freeze.review.snapshotId === attempt.review?.snapshotId) {
      freeze.state = 'blocked';
      freeze.failure = { code: 'CANDIDATE_CHECK_BLOCKED', reason: summary };
    }
  }
  refreshPlan(board);
  return ticket;
}

/** Called only with a verified publication or withdrawal, never directly from tool input. */
export function recordPlanArtifact(board: Board, ref: MilestoneRef & { output: string }, artifact: PlanArtifact) {
  workspace(board);
  const ticket = planTicket(board, ref.ticketId);
  const output = outputFor(ticket, ref.output);
  const previous = outputArtifact(ticket, ref.output);
  if (!output || ticket.status === 'cancelled' || (ticket.integrator && ticket.integrator !== ticket.id) || !artifact.sourceHead ||
    !Number.isSafeInteger(artifact.generation) || artifact.generation < 1 ||
    (previous && (artifact.generation < previous.generation || (artifact.generation === previous.generation &&
      (previous.sourceHead !== artifact.sourceHead || (previous.state === 'withdrawn' && artifact.state !== 'withdrawn')))))) {
    throw new PlanError(`Invalid artifact generation for ${ticket.id}/${ref.output}.`);
  }
  if (artifact.state === 'available') {
    for (const prereq of output.prerequisites ?? []) {
      const missing = dependencyBlocker(board, ticket, prereq);
      if (missing) throw new PlanError(`Output ${ref.output} is waiting on a prerequisite.`, [missing]);
    }
    for (const consumer of unique(artifact.availableTo, 'synced groups')) {
      logicalGroup(board, consumer);
      if (consumer !== ticket.groupId && !output.allowedGroups?.includes(consumer)) throw new PlanError(`Unauthorized artifact consumer ${consumer}.`);
    }
  }
  (ticket.planArtifacts ??= Object.create(null))[ref.output] = artifact;
  refreshPlan(board);
}
export function planWaits(board: Board) {
  const waits = new Map<string, PlanBlocker[]>();
  let names: TeamNames | undefined;
  for (const ticket of board.tickets) {
    if (ticket.status === 'cancelled' || ticket.status === 'done') continue;
    const blockers = ticket.active ? attemptBlockers(board, ticket, ticket.active)
      : ticket.status === 'submitted' ? acceptanceBlockers(board, ticket) : startBlockers(board, ticket, names ??= teamNames(board));
    if (ticket.active?.state === 'unknown') blockers.push(blocker('Native start is not verified.', ticket.id,
      'coordinator', actions.verifyStartup, 'startup reconciled'));
    if (blockers.length) waits.set(ticket.id, blockers);
  }
  function shortestChain(id: string) {
    const queue = [{ id, chain: [] as PlanBlocker[] }];
    const seen = new Set([id]);
    for (let i = 0; i < queue.length; i++) {
      const node = queue[i]!;
      for (const item of waits.get(node.id) ?? []) {
        const next = item.blockedBy.split('/')[0]!;
        const chain = [...node.chain, item];
        if ((item.wakeOn !== 'ticket settled' && item.wakeOn !== 'artifact available') || !waits.has(next) || next === node.id) return chain;
        if (!seen.has(next)) {
          seen.add(next);
          queue.push({ id: next, chain });
        }
      }
    }
    return waits.get(id) ?? [];
  }
  return [...waits].map(([id, blockers]) => ({ id, blockers, chain: shortestChain(id) }));
}
