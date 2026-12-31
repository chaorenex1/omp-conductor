import type { Database } from 'bun:sqlite';
import { ContributionError } from '../workspace/checkpoints.ts';
import { attemptSuperseded, revokeChangedGoalInputs } from './control.ts';
import { assertGroupDiscardable } from './group-checks.ts';
import type { Assignment, Board, Execution, Report } from './model.ts';
import { mainBranchId, rosterIncludes } from './names.ts';

// Retained for reading legacy plans and receipts, not for controlling execution.
export interface MilestoneRef { ticketId: string; output?: string; generation?: number }
export type PinnedInput = MilestoneRef & { ticketVersion?: number; producerAttemptId?: string };
type MilestoneKind = 'start' | 'accept' | 'observe';
type MilestoneEdge = { [Kind in MilestoneKind]: MilestoneRef & { kind: Kind } }[MilestoneKind];
export type PlanEdge = MilestoneEdge | { kind: 'exclusive'; resource: string };
export interface PlanOutput {
  name: string;
  paths: string[];
  prerequisites?: MilestoneRef[];
  criteria?: string[];
}
export interface PlanArtifact {
  generation: number;
  sourceHead: string;
  availableTo: string[];
  state: 'available' | 'withdrawn';
  batchId: string;
  attemptId: string;
  ticketVersion: number;
  manifest: string;
  inputs: PinnedInput[];
  conditions: Record<string, number>;
  exposed?: true;
}
export interface GoalConditionDefinition {
  id: string;
  text: string;
  memberNames?: string[];
}
export interface GoalPlanDefinition {
  text: string;
  /** Explicit user requirements, not restrictions proposed in a personal plan or assignment. */
  constraints?: string[];
  exclusions?: string[];
  conditions: (GoalConditionDefinition & { required?: boolean; priority?: number; disputed?: boolean })[];
  openIssues?: string[];
}
export interface GoalPlan extends GoalPlanDefinition {
  revision: number;
  /** Last revision that changed instructions common to every attempt. */
  intentRevision?: number;
  conditions: (GoalPlanDefinition['conditions'][number] & { revision: number })[];
}

export type GoalSource = { kind: 'startup' | 'feedback' | 'legacy'; text: string; feedbackId?: number };
export type ConditionChange = { id: string; previousRevision?: number; revision?: number };
export type GoalVersion = { goalPlan: GoalPlan; source: GoalSource; conditionChanges?: ConditionChange[] };

export function goalSource(board: Board, revision = board.goalPlan?.revision): GoalSource | undefined {
  if (revision === undefined) return { kind: 'startup', text: board.goal };
  const history = board.goalHistory;
  if (history?.length) {
    const latest = history[history.length - 1]!;
    return (latest.goalPlan.revision === revision ? latest : history.findLast(item => item.goalPlan.revision === revision))?.source;
  }
  const plan = board.goalPlan;
  if (plan && revision === plan.revision) return { kind: 'legacy', text: plan.text };
}

export function goalHistory(board: Board): GoalVersion[] {
  if (board.goalHistory) return board.goalHistory;
  if (!board.goalPlan) return [];
  return [{ goalPlan: board.goalPlan, source: goalSource(board)! }];
}

export function recordGoal(board: Board, goalPlan: GoalPlan, source: GoalSource, conditionChanges?: ConditionChange[]) {
  const previousIntent = board.goalPlan?.intentRevision;
  (board.goalHistory ??= goalHistory(board)).push({ goalPlan, source, conditionChanges });
  board.goalPlan = goalPlan;
  if (conditionChanges?.length || goalPlan.intentRevision !== previousIntent) revokeChangedGoalInputs(board, goalPlan.revision);
}

export function effectiveGoal(board: Board) {
  const plan = board.goalPlan;
  return { text: plan?.text ?? board.goal, revision: plan?.revision, source: goalSource(board),
    userConditions: { constraints: plan?.constraints, exclusions: plan?.exclusions, conditions: plan?.conditions } };
}

export function currentGoalContext(board: Board): string {
  const goal = board.goalPlan;
  if (goal === undefined) return `Current team goal (Main's startup assignment; no registered revision):\n${board.goal}`;
  const unavailable = (field: string) => `Current team goal unavailable: invalid or missing ${field} in the saved goal plan. ` +
    'Run /reconcile status and clarify the saved goal record before starting or resuming team work.';
  if (!goal || typeof goal.text !== 'string' || !/\S/.test(goal.text) || !Number.isSafeInteger(goal.revision) || goal.revision <= 0) {
    return unavailable('text or revision');
  }
  if (!Array.isArray(goal.conditions)) return unavailable('conditions');
  const context = [`Current team goal (revision ${goal.revision}):\n${goal.text}`];
  const source = goalSource(board);
  if (source) context.push(`Goal revision source: ${source.kind === 'feedback' ? `user feedback #${source.feedbackId}`
    : source.kind === 'startup' ? 'Main\'s startup assignment' : 'legacy goal record'}.`);
  for (const [field, label] of [['constraints', 'User constraint'], ['exclusions', 'User exclusion']] as const) {
    const rules = goal[field];
    if (rules === undefined) continue;
    if (!Array.isArray(rules)) return unavailable(field);
    for (const text of rules) {
      if (typeof text !== 'string' || !/\S/.test(text)) return unavailable(field);
      context.push(`${label}: ${text}`);
    }
  }
  if (goal.conditions.length) context.push('Recorded user conditions:');
  for (const condition of goal.conditions) {
    if (!condition || typeof condition.id !== 'string' || !/\S/.test(condition.id) ||
        typeof condition.text !== 'string' || !/\S/.test(condition.text) || !Number.isSafeInteger(condition.revision) ||
        condition.revision <= 0 || condition.revision > goal.revision) return unavailable('conditions or condition revisions');
    const { id, revision, text, memberNames } = condition;
    if (memberNames !== undefined && (!Array.isArray(memberNames) || !memberNames.length ||
        memberNames.some(name => typeof name !== 'string' || !/\S/.test(name) || name.trim() !== name))) {
      return unavailable('condition scope');
    }
    context.push(`Condition ${id} (revision ${revision}; ${memberNames ? `members: ${memberNames.join(', ')}` : 'all members'}): ${text}`);
  }
  return context.join('\n');
}
export interface GroupDefinition {
  purpose?: string;
  memberNames?: string[];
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
}
export interface LogicalGroup extends GroupDefinition {
  /** Physical branches have a kind; older group records have none. */
  kind?: 'main' | 'branch';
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
}
export interface PlanBlocker {
  reason: string;
  blockedBy: string;
  owner: string;
  nextAction: string;
  wakeOn: string;
}
export class PlanError extends Error {
  constructor(message: string, readonly blockers: PlanBlocker[] = []) { super(message); }
}

const reservedNames = { main: true, integration: true, coordinator: true, task: true, local: true, blobs: true, changes: true, mcp: true };
const windowsDevice = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/;

export function teamMemberName(member: string): string {
  return member.slice(member.lastIndexOf('.') + 1);
}

export function executionMemberName(execution: Execution): string {
  const attempt = execution.active ?? execution.history.at(-1);
  return attempt ? teamMemberName(attempt.member) : execution.name;
}

export function assertTeamName(board: Board, name: string, except?: LogicalGroup): void {
  if (!/^[A-Za-z][A-Za-z0-9]{0,31}$/.test(name)) {
    throw new PlanError('A team name must start with an ASCII letter and contain at most 32 ASCII letters or digits.');
  }
  const lower = name.toLowerCase();
  if (Object.hasOwn(reservedNames, lower) || windowsDevice.test(lower)) throw new PlanError(`Reserved team name: ${name}.`);
  const coordinator = board.workspace?.coordinatorMember ?? board.coordinator?.member;
  if ((coordinator && teamMemberName(coordinator).toLowerCase() === lower) ||
      board.workspace?.coordinatorNames?.some(name => teamMemberName(name).toLowerCase() === lower) ||
      board.groups?.some(group => group !== except && (group.name.toLowerCase() === lower || group.groupId.toLowerCase() === lower))) {
    throw new PlanError(`Team name is already occupied: ${name}.`);
  }
}

function workspace(board: Board) {
  const state = board.workspace;
  if (board.closed || !state?.head) throw new PlanError('A prepared workspace run is required.');
  return state;
}

export function logicalGroup(board: Board, id: string): LogicalGroup {
  const group = board.groups?.find(group => group.groupId === id);
  if (!group) throw new PlanError(`Unknown logical group: ${id}`);
  return group;
}

export function executions(board: Board): Execution[] {
  return board.executions ?? [];
}

export function planExecution(board: Board, id: string): Execution {
  const execution = board.executions?.find(execution => execution.id === id);
  if (!execution) throw new PlanError(`Unknown execution: ${id}`);
  return execution;
}

function editableGroup(board: Board, id: string, expectedRev: number | undefined) {
  if (workspace(board).recovery) throw new PlanError('Workspace recovery must finish before changing groups.');
  const group = logicalGroup(board, id);
  if (expectedRev !== group.planRev) throw new PlanError(`Stale group ${id}; expected planRev ${group.planRev}.`);
  if (group.kind === 'main' || group.legacyDraft) throw new PlanError(`Branch ${id} is not a working group.`);
  if (group.state === 'discarded') throw new PlanError(`Group ${id} was discarded.`);
  return group;
}

function memberNames(names: string[] | undefined) {
  if (!names) return;
  if (names.some(name => !name.trim() || name !== name.trim())) throw new PlanError('Group member names must be exact non-empty native names.');
  if (new Set(names).size !== names.length) throw new PlanError('Duplicate native member name in the group.');
  return [...names];
}

export function createPlanGroup(board: Board, name: string, definition: GroupDefinition = {}): LogicalGroup {
  const state = workspace(board);
  if (state.recovery) throw new PlanError('Workspace recovery must finish before changing groups.');
  assertTeamName(board, name);
  return addGroup(board, name, state.head!, definition, name, definition.memberNames ? 'branch' : undefined);
}

function addGroup(board: Board, name: string, head: string, definition: GroupDefinition,
  groupId = name, kind?: LogicalGroup['kind']): LogicalGroup {
  const group: LogicalGroup = {
    ...definition, memberNames: memberNames(definition.memberNames), groupId, name, kind, charterRev: 1, planRev: 1,
    ...(kind === 'branch' && { fork: head }),
    source: { branch: mainBranchId(board), head }, syncedRev: head, head,
    mountGeneration: 1, workRev: 0, state: kind ? 'active' : 'planning', members: [],
  };
  (board.groups ??= []).push(group);
  return group;
}

export function revisePlanGroup(board: Board, id: string, expectedRev: number | undefined, patch: GroupDefinition, name?: string) {
  const group = editableGroup(board, id, expectedRev);
  if (name !== undefined && name !== group.name) {
    assertTeamName(board, name, group);
    if (group.kind && (group.view || group.members.length || group.checkpointId || group.head !== group.fork ||
        board.preparations?.some(row => row.group === id) || board.tickets.some(ticket => ticket.groupId === id))) {
      throw new PlanError('A referenced branch cannot be renamed. Create a new group instead.');
    }
  }
  const members = memberNames(patch.memberNames);
  if (members !== undefined) group.memberNames = members;
  if (patch.purpose !== undefined) group.purpose = patch.purpose;
  if (name !== undefined) {
    group.name = name;
    if (group.kind) group.groupId = name;
  }
  group.planRev++;
  group.charterRev++;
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
  return group;
}

export function discardPlanGroup(board: Board, id: string, expectedRev: number | undefined, reason: string, db?: Database) {
  const group = editableGroup(board, id, expectedRev);
  if (!reason.trim()) throw new PlanError('Discard reason cannot be empty.');
  assertGroupDiscardable(board, group, db);
  group.reason = reason.trim();
  group.state = 'discarded';
  group.planRev++;
  return group;
}

export function ensureMainBranch(board: Board): LogicalGroup {
  const state = workspace(board);
  const id = mainBranchId(board);
  const main = board.groups?.find(group => group.groupId === id);
  if (main && main.kind !== 'main') throw new PlanError(`Reconcile the existing group ${id} before mounting the team mainline.`);
  return main ?? addGroup(board, id, state.head!, {}, id, 'main');
}

type NativeAttempt = { name: string; member?: string; parentSid: string; parentMember: string; role: string;
  roleSource?: Assignment['roleSource']; callId: string; spawnKey: string };

function nativeTaskIdentity(board: Board, input: NativeAttempt) {
  const state = workspace(board);
  if (state.recovery) throw new PlanError('Workspace recovery must finish before starting a native attempt.');
  if (board.paused || board.control?.mode === 'stopping') throw new PlanError('The workspace is not accepting native tasks.');
  const { name, parentSid, parentMember, role, callId, spawnKey, member = `${parentMember}.${name}`,
    roleSource = { kind: 'task' as const, name: role } } = input;
  const localMember = teamMemberName(member);
  if (!parentSid || !parentMember || state.coordinator?.session !== parentSid || state.coordinatorMember !== parentMember) {
    throw new PlanError('The native task parent is not the current coordinator.');
  }
  if (!name || name !== name.trim() || !role || !callId || !spawnKey || !localMember || `${parentMember}.${localMember}` !== member) {
    throw new PlanError('Native task identity is incomplete or is not a direct child of the coordinator.');
  }
  const spawn = { parentSid, callId, key: spawnKey };
  const prior = board.executions?.find(execution => execution.spawn?.parentSid === parentSid && execution.spawn.callId === callId &&
    execution.spawn.key === spawnKey);
  return { state, member, roleSource, spawn, prior };
}

function resumableExecution(board: Board, name: string, runEpoch: number) {
  let resumable: Execution | undefined;
  for (const execution of executions(board)) {
    if (execution.name !== name) continue;
    if (execution.active) throw new PlanError(`Expert ${name} already has an active execution.`);
    const last = execution.history.at(-1);
    if (last?.state !== 'interrupted' || last.runEpoch === undefined || last.runEpoch > runEpoch) continue;
    const group = board.groups?.find(group => group.groupId === execution.groupId);
    if (group?.kind !== 'branch' || group.state === 'discarded') continue;
    if (resumable) throw new PlanError(`Expert ${name} has multiple interrupted executions; recovery is ambiguous.`);
    resumable = execution;
  }
  return resumable;
}

function assignedGroup(board: Board, name: string, member: string) {
  let selected: LogicalGroup | undefined;
  for (const group of board.groups ?? []) {
    if (group.state === 'discarded' || !group.memberNames || !rosterIncludes(group.memberNames, name, teamMemberName(member))) continue;
    if (selected) throw new PlanError(`Expert ${name} belongs to multiple groups. Assign it to exactly one before dispatch.`);
    selected = group;
  }
  return selected ?? board.groups?.find(group => group.groupId === 'DefaultBranch');
}

/** Pin the branch before mount I/O; only actual child entry creates an active execution. */
export function reserveNativeBranch(board: Board, input: NativeAttempt): SharedAssignment {
  const { state, member, roleSource, prior } = nativeTaskIdentity(board, input);
  if (prior) throw new PlanError('The native spawn was already used.');
  const resumed = resumableExecution(board, input.name, state.runEpoch);
  const main = ensureMainBranch(board);
  const id = resumed?.id ?? crypto.randomUUID();
  const group = resumed ? logicalGroup(board, resumed.groupId) :
    assignedGroup(board, input.name, member) ?? createPlanGroup(board, 'DefaultBranch', { memberNames: [] });
  if (group.state === 'paused' || group.state === 'discarded' || group.legacyDraft || group.kind === 'main') {
    throw new PlanError(`Group ${group.groupId} is unavailable. Check the group roster and branch status.`);
  }
  if (!group.kind) {
    if (group.view || group.members.length || group.checkpointId) throw new PlanError(`Reconcile the legacy group ${group.groupId} first.`);
    group.kind = 'branch';
    group.state = 'active';
    group.head = group.syncedRev = group.fork = main.head;
    group.source = { branch: main.groupId, head: main.head };
  }
  const goal = board.goalPlan;
  const conditionRevisions = Object.fromEntries(goal?.conditions.flatMap<readonly [string, number]>(condition =>
    !condition.memberNames || rosterIncludes(condition.memberNames, input.name, teamMemberName(member)) ? [[condition.id, condition.revision]] : []) ?? []);
  return { id, member, group: group.groupId, generation: group.mountGeneration, version: resumed?.version ?? 1,
    role: input.role, roleSource: { ...roleSource }, goalRevision: goal?.revision ?? 0, conditionRevisions,
    parentSid: input.parentSid, session: input.parentSid, phase: 'work', attemptId: crypto.randomUUID(),
    authRev: (resumed?.history.at(-1)?.authRev ?? 0) + 1, runEpoch: state.runEpoch, controlRevision: board.control?.revision ?? 0,
    state: 'reserved' };
}

export function beginNativeAttempt(board: Board, input: NativeAttempt, reservation?: SharedAssignment): SharedAssignment {
  const { state, member, spawn, prior } = nativeTaskIdentity(board, input);
  const { name, role } = input;
  if (prior) {
    const attempt = prior.active;
    if (!attempt || attempt.runEpoch !== state.runEpoch || prior.name !== name || attempt.role !== role || attempt.member !== member ||
        attemptSuperseded(board, prior, attempt)) {
      throw new PlanError('The native spawn is retired or belongs to a different execution.');
    }
    return { ...attempt };
  }
  const attempt = { ...(reservation ?? reserveNativeBranch(board, input)) };
  const group = logicalGroup(board, attempt.group);
  const resumed = resumableExecution(board, name, state.runEpoch);
  const recorded = board.executions?.find(execution => execution.id === attempt.id);
  if (attempt.state !== 'reserved' || attempt.member !== member || attempt.role !== role || attempt.parentSid !== spawn.parentSid ||
      attempt.runEpoch !== state.runEpoch || attempt.generation !== group.mountGeneration || attempt.authRev !== (resumed?.history.at(-1)?.authRev ?? 0) + 1 ||
      group.kind !== 'branch' || group.state !== 'active' || recorded !== resumed ||
      (resumed ? resumed.groupId !== attempt.group : assignedGroup(board, name, member) !== group) ||
      attemptSuperseded(board, { id: attempt.id, name }, attempt)) {
    throw new PlanError('The prepared branch no longer matches the original native task.');
  }
  if (resumed) {
    resumed.spawn = spawn;
    resumed.active = attempt;
    resumed.status = 'running';
    delete resumed.reason;
  } else {
    (board.executions ??= []).push({ id: attempt.id, name, groupId: group.groupId,
      planningGroupId: group.groupId, version: attempt.version, status: 'running',
      active: attempt, history: [], spawn });
  }
  board.planSeq = (board.planSeq ?? 0) + 1;
  group.members.push({ dutyId: `${attempt.id}/${attempt.attemptId}`, ticketId: attempt.id, attemptId: attempt.attemptId, member,
    phase: 'work', joinedSeq: board.planSeq });
  return { ...attempt };
}

function currentAttempt(board: Board, claim: Assignment) {
  const state = workspace(board);
  const execution = planExecution(board, claim.id);
  const attempt = execution.active;
  if (!claim.attemptId || !attempt || claim.attemptId !== attempt.attemptId || claim.member !== attempt.member ||
      claim.authRev !== attempt.authRev || claim.runEpoch !== state.runEpoch || claim.runEpoch !== attempt.runEpoch ||
      claim.group !== attempt.group || claim.group !== execution.groupId || claim.parentSid !== attempt.parentSid ||
      claim.parentSid !== state.coordinator?.session || claim.version !== attempt.version || claim.generation !== attempt.generation) {
    throw new PlanError('The attempt is stale, closed, or belongs to a different session.');
  }
  const group = logicalGroup(board, attempt.group);
  if (attempt.generation !== group.mountGeneration) throw new PlanError('The mount generation has changed.');
  return { execution, attempt, group };
}

function checkAuthority(board: Board, execution: Execution, attempt: SharedAssignment) {
  if (attemptSuperseded(board, execution, attempt)) {
    throw new PlanError('The attempt is stale: its goal inputs or authority changed. Preserve the draft for the coordinator.');
  }
}

function checkEntry(board: Board, execution: Execution, attempt: SharedAssignment, group: LogicalGroup) {
  checkAuthority(board, execution, attempt);
  if (board.paused || group.state !== 'active') throw new PlanError(`Workspace writes are not open for group ${group.groupId}.`);
}

function checkRoot(group: LogicalGroup, attempt: SharedAssignment) {
  const view = group.view;
  if (!view || view.epoch !== attempt.runEpoch || view.generation !== attempt.generation ||
      view.cwd !== attempt.cwd || view.rootIdentity !== attempt.rootIdentity) {
    throw new PlanError('The bound workspace root has changed.');
  }
}

export function startAttempt(board: Board, claim: Assignment, cwd: string, rootIdentity: string): SharedAssignment {
  const { execution, attempt, group } = currentAttempt(board, claim);
  if (attempt.state !== 'reserved' || !cwd || !rootIdentity) {
    throw new PlanError('Only an unused native spawn can start with a verified workspace root.');
  }
  checkEntry(board, execution, attempt, group);
  const view = group.view;
  if (view?.epoch === attempt.runEpoch && view.generation === attempt.generation) {
    if (view.cwd !== cwd || view.rootIdentity !== rootIdentity) throw new PlanError('This group generation already has a different workspace root.');
  } else {
    group.view = { epoch: attempt.runEpoch, generation: group.mountGeneration, cwd, rootIdentity };
  }
  attempt.state = 'starting';
  attempt.cwd = cwd;
  attempt.rootIdentity = rootIdentity;
  return { ...attempt };
}

export function bindAttempt(board: Board, claim: Assignment, sid: string): SharedAssignment {
  const { execution, attempt, group } = currentAttempt(board, claim);
  if ((attempt.state !== 'starting' && attempt.state !== 'unknown') || claim.rootIdentity !== attempt.rootIdentity || claim.cwd !== attempt.cwd ||
      !sid || sid === attempt.parentSid || sid === board.hostMainSid ||
      board.executions?.some(record => record.active?.sid === sid || record.history.some(previous => previous.sid === sid))) {
    throw new PlanError('Session already used or native spawn not claimable.');
  }
  checkEntry(board, execution, attempt, group);
  checkRoot(group, attempt);
  delete execution.reason;
  attempt.state = 'active';
  attempt.sid = sid;
  return { ...attempt };
}

export function requireActiveAttempt(board: Board, claim: Assignment, sid: string, write = false): SharedAssignment {
  const { execution, attempt, group } = currentAttempt(board, claim);
  if (attempt.state !== 'active' || !sid || sid !== attempt.sid || claim.rootIdentity !== attempt.rootIdentity || claim.cwd !== attempt.cwd) {
    throw new PlanError('Only the bound session may use this workspace authorization.');
  }
  checkRoot(group, attempt);
  if (write) checkEntry(board, execution, attempt, group);
  return { ...attempt };
}

/** Revocation fences new writes without revoking the authority to settle issued work. */
export function assertWorkNotCancelled(board: Board, attempt: SharedAssignment): void {
  if (board.preparations?.some(row => row.goalId === board.workspace?.goalId && row.runEpoch === attempt.runEpoch &&
      row.parentSid === attempt.parentSid && row.attemptId === attempt.attemptId && row.cancelRequestedAt !== undefined)) {
    throw new PlanError('CANCELLED_WORK: Cancellation was requested for this expert; no new workspace write can start.');
  }
}

function releaseAttempt(board: Board, execution: Execution, attempt: SharedAssignment, state: AttemptState, report?: Report, batchId?: string) {
  const duty = logicalGroup(board, attempt.group).members.find(member => member.attemptId === attempt.attemptId)!;
  board.planSeq = (board.planSeq ?? 0) + 1;
  duty.leftSeq = board.planSeq;
  execution.history.push({ ...attempt, state, report, batchId });
  delete execution.active;
}

function sealAttempt(board: Board, execution: Execution, attempt: SharedAssignment, summary?: string, evidence: string[] = [], batchId?: string) {
  if (!summary?.trim()) throw new PlanError('Submitting requires a summary.');
  releaseAttempt(board, execution, attempt, 'sealed', { outcome: 'submit', summary, evidence }, batchId);
  execution.status = 'done';
  delete execution.reason;
}

/** Called in the transaction recording the final batch after operations and checks were verified. */
export function settlePublishedAttempt(board: Board, claim: SharedAssignment, summary: string, evidence: string[], batchId: string) {
  const { execution, attempt } = currentAttempt(board, claim);
  const batch = board.sealedBatches?.find(item => item.batchId === batchId);
  if (batch?.outcome !== 'submit' || batch.historical || batch.producerAttemptId !== attempt.attemptId || batch.sourceGroup !== attempt.group ||
      batch.ticketId !== execution.id || batch.ticketVersion !== attempt.version || !batch.attemptIds.includes(attempt.attemptId)) {
    throw new PlanError('A verified final batch for this exact attempt is required.');
  }
  requireActiveAttempt(board, claim, claim.sid ?? '');
  checkAuthority(board, execution, attempt);
  sealAttempt(board, execution, attempt, summary, evidence, batchId);
  return execution;
}

export type CloseOutcome = 'submit' | 'blocked' | 'interrupt' | 'refused' | 'unknown' | 'missing-handoff';
export function closeAttempt(board: Board, claim: Assignment, outcome: CloseOutcome, reason?: string, evidence: string[] = []): Execution {
  const { execution, attempt } = currentAttempt(board, claim);
  if (claim.sid && claim.sid !== attempt.sid) throw new PlanError('The completion does not belong to the bound session.');
  const pending = board.publicationPending;
  if (outcome !== 'unknown' && pending?.issuedAttemptIds?.includes(attempt.attemptId)) {
    throw new ContributionError('WORKSPACE_BUSY', `Publication ${pending.batchId} still owns an issued write from this attempt.`,
      { batchId: pending.batchId, attemptId: attempt.attemptId });
  }
  if (outcome === 'unknown') {
    if (attempt.state !== 'starting' && attempt.state !== 'unknown') throw new PlanError('Only a pending native spawn may have unknown startup.');
    attempt.state = 'unknown';
    execution.reason = 'START_UNKNOWN';
  } else if (outcome === 'submit') {
    requireActiveAttempt(board, claim, claim.sid ?? '', true);
    sealAttempt(board, execution, attempt, reason, evidence);
  } else {
    if (outcome === 'refused' && attempt.sid) throw new PlanError('Cannot release a launched session as an unstarted spawn.');
    let report: Report | undefined;
    if (outcome === 'blocked') {
      requireActiveAttempt(board, claim, claim.sid ?? '');
      checkAuthority(board, execution, attempt);
      if (!reason?.trim()) throw new PlanError('Reporting a blocker requires a summary.');
      report = { outcome, summary: reason, evidence };
    }
    releaseAttempt(board, execution, attempt, outcome === 'refused' ? 'released' : 'interrupted', report);
    execution.status = outcome === 'refused' ? 'cancelled' : 'blocked';
    delete execution.reason;
  }
  return execution;
}

export function executionStatus(execution: Execution, board?: Board): Execution['status'] | 'reserved' | 'starting' | 'accepted' | 'unknown' | 'stale' {
  const { active, history, status } = execution;
  const attempt = active ?? history.at(-1);
  if (board && attempt && attemptSuperseded(board, execution, attempt)) return 'stale';
  if (!active || active.sid) return status;
  if (active.nativeJob) return 'accepted';
  return active.state === 'reserved' || active.state === 'starting' ? active.state : 'unknown';
}
