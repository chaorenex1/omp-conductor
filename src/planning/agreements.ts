import guidance from '../../prompts/guidance.json';
import type { Database } from 'bun:sqlite';
import { digest } from '../baseline/baseline-git.ts';
import { ContributionError } from '../workspace/checkpoints.ts';
import { recordCollaborationInput } from '../collaboration/collaboration.ts';
import { coversPath, type FileDelta, type Tree } from '../collaboration/contribution-replay.ts';
import { controlEntryBlockers, excludedAlternative } from './control.ts';
import { mainlineSteps, type ExternalInput } from '../publication/external-input.ts';
import type { Board, Ticket } from './model.ts';
import { assertCommitmentTransfer, logicalGroup, planTicket, PlanError, refreshPlan, requireActiveAttempt, teamMemberName,
  type GroupPromise, type MilestoneRef, type PlanOutput, type SharedAssignment } from './plan.ts';
import type { SubmissionCheckProof } from '../collaboration/submission-check.ts';
export { acceptSettledProduction, assertGroupsComplete, groupReviewContext, groupsProjection, recordGroupRun, requestGroupReview, settleGroupReview,
  submitGroup, type GroupRunEvidence } from './group-checks.ts';

interface Issue {
  issueId: string;
  version: number;
  groupIds: string[];
  kind: 'agreement' | 'question';
  openedBy: string;
  contactTicketId?: string;
  proposals: { groupId: string; participant: string; proposal: string; evidence: string[] }[];
  affectedRefs: MilestoneRef[];
  decision?: { verdict: 'accept' | 'decline'; by: string; reason: string };
}
export type PinnedInput = MilestoneRef & { ticketVersion?: number; producerAttemptId?: string };
export interface StageOutput {
  ticketId: string;
  output: string;
  generation: number;
  mainRev: string;
  tree: string;
  batchId: string;
  groupId: string;
  attemptId: string;
  paths: string[];
  criteria: string[];
  conditions: Record<string, number>;
  inputs: PinnedInput[];
  evidence: string[];
  superseded?: { reason: string; mainRev: string };
}
export interface ProductionFact {
  ticketId: string;
  attemptId: string;
  mainRev: string;
  tree: string;
  batchId: string;
  paths: string[];
  checks: string[];
}
interface Consumption {
  providerTicketId: string;
  output: string;
  generation: number;
  sourceRev: string;
  groupId: string;
  syncedRev: string;
  consumerAttemptId?: string;
}
interface Transfer {
  groupId: string;
  promiseId: string;
  previousTicketId: string;
  previousOutput: string;
  successorTicketId: string;
  successorOutput: string;
  affected: { groupId: string; promiseId: string }[];
  reason: string;
}
interface GroupAgreements {
  issues: Issue[];
  stages: StageOutput[];
  production: ProductionFact[];
  consumption: Consumption[];
  transfers: Transfer[];
}
declare module './model.ts' { interface Board { groupAgreements?: GroupAgreements } }

export function groupWrite(board: Board) {
  if (!board.workspace || !board.workspace.head || board.closed) throw new PlanError('An open workspace is required.');
  const blockers = controlEntryBlockers(board).filter(item => item.blockedBy === 'final-verification');
  if (blockers.length) throw new PlanError(blockers[0]!.reason, blockers);
}
function agreements(board: Board) {
  return board.groupAgreements ??= { issues: [], stages: [], production: [], consumption: [], transfers: [] };
}
export function nonblank(value: string, label: string) {
  if (!value.trim()) throw new PlanError(`${label} cannot be empty.`);
  return value.trim();
}
function hasScope(root: string, other: string) { return coversPath(root, other) || coversPath(other, root); }
function artifact(ticket: Ticket, output: string) {
  return ticket.planArtifacts && Object.hasOwn(ticket.planArtifacts, output) ? ticket.planArtifacts[output] : undefined;
}
function declared(ticket: Ticket, name: string) {
  return (!ticket.integrator || ticket.integrator === ticket.id) && ticket.outputs?.find(output => output.name === name) || undefined;
}
function activeGroup(board: Board, id: string) {
  const group = logicalGroup(board, id);
  if (group.state === 'discarded' || excludedAlternative(board, id)) throw new PlanError(`Group ${id} is no longer responsible for new work.`);
  return group;
}
function head(board: Board) { return board.workspace!.head!; }
function reaches(board: Board, revision: string, target: string) {
  try { mainlineSteps(board, target, revision); return true; }
  catch (error) {
    if (error instanceof ContributionError && error.code === 'SYNC_GAP') return false;
    throw error;
  }
}

/** Floating references may follow a recorded successor; explicitly pinned versions never alias. */
export function resolveStageRef(board: Board, ref: PinnedInput, planned = false): PinnedInput {
  if (!ref.output || ref.generation !== undefined || !board.groupAgreements?.transfers.length) return ref;
  for (const transfer of board.groupAgreements.transfers) {
    if (ref.ticketId !== transfer.previousTicketId || ref.output !== transfer.previousOutput) continue;
    const previous = planTicket(board, transfer.previousTicketId);
    // A responsibility change does not withdraw an already usable generation.
    if (!planned && artifact(previous, transfer.previousOutput)?.state === 'available') return ref;
    ref = { ticketId: transfer.successorTicketId, output: transfer.successorOutput };
  }
  return ref;
}
export function inputStage(board: Board, groupId: string, original: PinnedInput): PinnedInput | undefined {
  const ref = resolveStageRef(board, original);
  const provider = board.tickets.find(ticket => ticket.id === ref.ticketId);
  if (!provider || excludedAlternative(board, provider.groupId)) return;
  const output = ref.output;
  if (!output) {
    const proof = provider.history.at(-1);
    if (provider.status !== 'done' || !proof?.attemptId || proof.state !== 'sealed' || proof.version !== provider.version ||
        (ref.ticketVersion !== undefined && ref.ticketVersion !== provider.version) ||
        (ref.producerAttemptId !== undefined && ref.producerAttemptId !== proof.attemptId) ||
        board.goalPlan?.conditions.some(c => provider.covers?.includes(c.id) && proof.conditionRevisions?.[c.id] !== c.revision)) return;
    return { ticketId: provider.id, ticketVersion: provider.version, producerAttemptId: proof.attemptId };
  }
  const stage = artifact(provider, output);
  if (stage?.state !== 'available' || !stage.availableTo.includes(groupId) ||
      (ref.generation !== undefined && stage.generation !== ref.generation)) return;
  const verified = board.groupAgreements?.stages.findLast(row => row.ticketId === ref.ticketId && row.output === output &&
    row.generation === stage.generation);
  if (verified && (verified.superseded || Object.entries(verified.conditions).some(([id, revision]) =>
      !board.goalPlan?.conditions.some(c => c.id === id && c.revision === revision)) ||
      verified.inputs.some(input => !inputStage(board, verified.groupId, input)))) return;
  return { ticketId: ref.ticketId, output, generation: stage.generation };
}
function stageKey(stage: Pick<StageOutput, 'ticketId' | 'output' | 'generation'>) {
  return `${stage.ticketId}/${stage.output}@${stage.generation}`;
}
function stageUsers(board: Board, stage: StageOutput) {
  const output = declared(planTicket(board, stage.ticketId), stage.output);
  return [...new Set([stage.groupId, ...output?.allowedGroups ?? []])];
}
function stageSubscribers(board: Board, stage: StageOutput) {
  // All named recipients were notified that the generation was ready or waiting for sync.
  const subscribers = new Set(stageUsers(board, stage).filter(groupId => {
    const group = board.groups?.find(group => group.groupId === groupId);
    return group && group.state !== 'discarded' && !excludedAlternative(board, groupId);
  }));
  for (const item of board.groupAgreements?.consumption ?? []) {
    if (item.providerTicketId === stage.ticketId && item.output === stage.output && item.generation === stage.generation) subscribers.add(item.groupId);
  }
  const refers = (ref: MilestoneRef) => {
    const resolved = resolveStageRef(board, ref);
    return resolved.ticketId === stage.ticketId && resolved.output === stage.output &&
      (resolved.generation === undefined || resolved.generation === stage.generation);
  };
  for (const ticket of board.tickets) if (ticket.status !== 'cancelled' && ticket.groupId &&
      (ticket.inputs?.some(refers) || ticket.edges?.some(edge => 'ticketId' in edge && refers(edge)) ||
        ticket.outputs?.some(output => output.prerequisites?.some(refers)))) subscribers.add(ticket.groupId);
  for (const group of board.groups ?? []) for (const promise of group.promises ?? []) {
    const provider = promiseProvider(board, group.groupId, promise);
    if (provider?.ticket.id === stage.ticketId && provider.output === stage.output) {
      for (const consumer of promise.consumerGroupIds) subscribers.add(consumer);
    }
  }
  return subscribers;
}
function stageNotice(board: Board, db: Database, stage: StageOutput, groupId: string, kind: 'ready' | 'outdated' | 'blocked', message: string,
  suffix = '') {
  recordCollaborationInput(board, db, { kind, groupId, key: `${stageKey(stage)}${suffix}`, sourceGroup: stage.groupId,
    targetRev: kind === 'ready' ? stage.mainRev : head(board), summary: message });
}
function invalidate(board: Board, db: Database | undefined, stage: StageOutput, reason: string) {
  if (stage.superseded) return;
  stage.superseded = { reason, mainRev: head(board) };
  const current = artifact(planTicket(board, stage.ticketId), stage.output);
  const subscribers = db && stageSubscribers(board, stage);
  if (current?.generation === stage.generation) {
    current.state = 'withdrawn';
    current.availableTo = [];
  }
  if (db && subscribers) for (const groupId of subscribers) {
    stageNotice(board, db, stage, groupId, 'outdated', `${stageKey(stage)} is no longer current.`);
  }
}
function invalidateInputs(board: Board, db?: Database) {
  let changed: boolean;
  let invalidated = false;
  do {
    changed = false;
    for (const stage of board.groupAgreements?.stages ?? []) {
      if (stage.superseded) continue;
      const ticket = planTicket(board, stage.ticketId);
      const recorded = artifact(ticket, stage.output);
      if (recorded?.state !== 'available' || recorded.generation !== stage.generation || excludedAlternative(board, stage.groupId) ||
          stage.inputs.some(input => !inputStage(board, stage.groupId, input)) ||
          Object.entries(stage.conditions).some(([id, revision]) => !board.goalPlan?.conditions.some(c => c.id === id && c.revision === revision))) {
        invalidate(board, db, stage, 'A required input or condition changed.');
        changed = invalidated = true;
      }
    }
  } while (changed);
  return invalidated;
}
export function reconcileGroupInputs(board: Board, db: Database) {
  if (!board.workspace) return;
  do { refreshPlan(board); } while (invalidateInputs(board, db));
}
export function reconcileGroupPublications(board: Board, db: Database) {
  const latest = board.publications?.at(-1);
  if (!latest || latest.publishedRev !== head(board)) return;
  for (const stage of board.groupAgreements?.stages ?? []) {
    if (!stage.superseded && stage.mainRev !== latest.publishedRev && stageTouched(stage, latest.files)) {
      invalidate(board, db, stage, 'A published change intersected the output scope.');
    }
  }
  reconcileGroupInputs(board, db);
}

function stageTouched(stage: StageOutput, files: readonly FileDelta[]) {
  return files.some(file => [file.path, file.before?.path, file.after?.path]
    .some(path => path && stage.paths.some(scope => hasScope(scope, path))));
}

/** Withdraw only stages whose bytes or pinned inputs were changed, not their historical consumption. */
export function reconcileExternalInputs(board: Board, db: Database, input: ExternalInput): void {
  if (!board.workspace || input.revision !== head(board)) return;
  for (const stage of board.groupAgreements?.stages ?? []) {
    if (!stage.superseded && stage.mainRev !== input.revision && stageTouched(stage, input.files)) {
      invalidate(board, db, stage, 'A verified user worktree change intersected the output scope.');
    }
  }
  reconcileGroupInputs(board, db);
}

interface OutputChecks { checks?: readonly (SubmissionCheckProof | undefined)[]; candidate?: Tree }
interface OutputSettlement extends OutputChecks { db: Database; batchId: string; tree: string }
function stagePrerequisites(attempt: SharedAssignment, ticket: Ticket, output: PlanOutput): PinnedInput[] {
  // Handoff may have started before a separate consumption mutation updated the active claim.
  const authority = ticket.active?.attemptId === attempt.attemptId ? ticket.active : attempt;
  return [...authority.inputVersions ?? [], ...output.prerequisites ?? []];
}
function outputDeclarations(board: Board, attempt: SharedAssignment, names: readonly string[], paths: readonly string[], context: OutputChecks) {
  const ticket = planTicket(board, attempt.id);
  if (new Set(names).size !== names.length) throw new PlanError('Duplicate output in the handoff.');
  const outputs = new Map<string, PlanOutput>();
  for (const name of names) {
    const output = declared(ticket, name);
    if (!output || board.groupAgreements?.transfers.some(row => row.previousTicketId === ticket.id && row.previousOutput === name)) {
      throw new PlanError(`This attempt is not the current declared publisher of ${name}.`);
    }
    const promises = logicalGroup(board, attempt.group).promises?.filter(promise => promise.output === name) ?? [];
    if (promises.some(promise => promise.consumerGroupIds.some(groupId => !output.allowedGroups?.includes(groupId)))) {
      throw new PlanError(`Stage ${name} must authorize the consumers of its declared commitments.`);
    }
    const touched = paths.some(path => output.paths.some(scope => coversPath(scope, path)));
    const prior = !paths.length && board.groupAgreements?.stages.findLast(row => row.ticketId === ticket.id && row.output === name);
    const reverified = !paths.length && context.candidate && output.criteria?.length && prior &&
      (prior.attemptId !== attempt.attemptId || prior.superseded);
    if (!touched && !reverified) {
      throw new PlanError(`No newly published contribution proves ${name}; an empty batch needs fresh named checks for an existing output.`);
    }
    if (!context.candidate) throw new PlanError(`Stage ${name} requires the verified published candidate.`);
    const remaining = new Set(output.paths);
    for (const path of context.candidate.keys()) {
      for (const scope of remaining) if (coversPath(scope, path)) remaining.delete(scope);
      if (!remaining.size) break;
    }
    if (remaining.size) throw new PlanError(`The published candidate is missing declared output content for ${name}: ${[...remaining].join(', ')}.`);
    for (const criterion of output.criteria ?? []) if (!context.checks?.some(check => check?.name === criterion && check.outcome === 'passed')) {
      throw new PlanError(`Stage ${name} is missing verified configured check ${criterion}.`);
    }
    outputs.set(name, output);
  }
  const ordered: PlanOutput[] = [];
  const visited = new Set<string>();
  function visit(output: PlanOutput) {
    if (visited.has(output.name)) return;
    visited.add(output.name);
    for (const input of stagePrerequisites(attempt, ticket, output)) {
      if (!input.output) {
        if (!inputStage(board, attempt.group, input)) throw new PlanError(`Stage ${output.name} is waiting for ${input.ticketId}.`);
        continue;
      }
      const resolved = resolveStageRef(board, input);
      const upstream = resolved.ticketId === ticket.id && resolved.generation === undefined && outputs.get(resolved.output!);
      if (upstream) { visit(upstream); continue; }
      const pin = inputStage(board, attempt.group, input);
      const stage = pin && board.groupAgreements?.stages.find(row => row.ticketId === pin.ticketId && row.output === pin.output && row.generation === pin.generation);
      if (!pin || stage?.paths.some(scope => paths.some(path => hasScope(scope, path)))) {
        throw new PlanError(`Stage ${output.name} requires a current, unaffected ${input.ticketId}/${input.output}.`);
      }
    }
    ordered.push(output);
  }
  for (const output of outputs.values()) visit(output);
  return ordered;
}

export function checkOutputs(board: Board, attempt: SharedAssignment, names: readonly string[], paths: readonly string[],
  evidence: readonly string[], context: OutputChecks = {}) {
  if (!names.length) return;
  if (!evidence.some(item => item.trim())) throw new PlanError('A stage output requires evidence.');
  outputDeclarations(board, attempt, names, paths, context);
}

/** Record only from the transaction that settled the corresponding candidate. */
export function recordOutputs(board: Board, attempt: SharedAssignment, names: readonly string[], paths: readonly string[],
  evidence: readonly string[], context: OutputSettlement) {
  const state = agreements(board);
  const mainRev = head(board);
  const group = logicalGroup(board, attempt.group);
  if (group.syncedRev !== mainRev && (names.length || paths.length)) throw new PlanError('The settled branch is not on the published revision.');
  const verified = context.checks?.filter(check => check?.candidateTree === context.tree) ?? [];
  const outputs = outputDeclarations(board, attempt, names, paths, { ...context, checks: verified });
  if (!state.production.some(fact => fact.batchId === context.batchId && fact.attemptId === attempt.attemptId)) {
    state.production.push({ ticketId: attempt.id, attemptId: attempt.attemptId, mainRev, tree: context.tree, batchId: context.batchId,
      paths: [...paths], checks: verified.map(check => check!.name) });
  }
  const ticket = planTicket(board, attempt.id);
  for (const output of outputs) {
    const previous = artifact(ticket, output.name);
    const old = previous && state.stages.find(row => row.ticketId === ticket.id && row.output === output.name && row.generation === previous.generation);
    if (old) invalidate(board, context.db, old, 'A new generation replaces this output.');
    for (const transfer of state.transfers) {
      const successor = resolveStageRef(board, { ticketId: transfer.previousTicketId, output: transfer.previousOutput }, true);
      if (successor.ticketId !== ticket.id || successor.output !== output.name) continue;
      const replaced = state.stages.findLast(row => row.ticketId === transfer.previousTicketId && row.output === transfer.previousOutput && !row.superseded);
      if (replaced) invalidate(board, context.db, replaced, 'The successor output replaced this generation.');
    }
    const inputs = stagePrerequisites(attempt, ticket, output).map(input => inputStage(board, group.groupId, input)!);
    const stage: StageOutput = { ticketId: ticket.id, output: output.name, generation: (previous?.generation ?? 0) + 1,
      mainRev, tree: context.tree, batchId: context.batchId, groupId: group.groupId, attemptId: attempt.attemptId,
      paths: output.paths, criteria: output.criteria ?? [], conditions: attempt.conditionRevisions ?? {}, inputs, evidence: [...evidence] };
    state.stages.push(stage);
    const availableTo = [group.groupId];
    (ticket.planArtifacts ??= Object.create(null))[output.name] = { generation: stage.generation, sourceHead: mainRev, availableTo, state: 'available' };
    for (const consumer of output.allowedGroups ?? []) if (consumer !== group.groupId && !excludedAlternative(board, consumer)) {
      const receiving = logicalGroup(board, consumer);
      if (receiving.state === 'discarded') continue;
      if (reaches(board, receiving.syncedRev, mainRev)) {
        availableTo.push(consumer);
        stageNotice(board, context.db, stage, consumer, 'ready', `${stageKey(stage)} is synced and ready to consume.`);
      } else stageNotice(board, context.db, stage, consumer, 'blocked', `${stageKey(stage)} was published; synchronize this branch before consuming it.`);
    }
  }
  invalidateInputs(board, context.db);
  refreshPlan(board);
}

export function syncOutputs(board: Board, groupId: string, db?: Database) {
  if (!board.workspace) return;
  const group = logicalGroup(board, groupId);
  if (group.state === 'discarded' || excludedAlternative(board, groupId)) return;
  invalidateInputs(board, db);
  for (const stage of board.groupAgreements?.stages ?? []) {
    if (stage.superseded || !stageUsers(board, stage).includes(groupId) || !reaches(board, group.syncedRev, stage.mainRev)) continue;
    const current = artifact(planTicket(board, stage.ticketId), stage.output);
    if (!current || current.state !== 'available' || current.generation !== stage.generation || current.availableTo.includes(groupId)) continue;
    current.availableTo.push(groupId);
    if (db) stageNotice(board, db, stage, groupId, 'ready', `${stageKey(stage)} is synced and ready to consume.`);
  }
  refreshPlan(board);
}

export function consumeOutput(board: Board, db: Database, claim: SharedAssignment | undefined,
  request: { groupId: string; providerTicketId: string; output: string; generation: number }) {
  groupWrite(board);
  const consumer = claim && requireActiveAttempt(board, claim, claim.sid ?? '');
  if (consumer && consumer.group !== request.groupId) throw new PlanError('Only the consumer group may confirm its own input.');
  const group = activeGroup(board, request.groupId);
  const ref = { ticketId: request.providerTicketId, output: request.output, generation: request.generation };
  const stage = board.groupAgreements?.stages.find(row => row.ticketId === ref.ticketId && row.output === ref.output && row.generation === ref.generation);
  if (!stage || !inputStage(board, group.groupId, ref) || !reaches(board, group.syncedRev, stage.mainRev)) {
    throw new PlanError('Consumption requires the current, actually synchronized output generation.');
  }
  if (consumer) {
    // requireActiveAttempt authenticates and returns a copy: persist the new dependency on the durable live claim.
    const current = planTicket(board, consumer.id).active!;
    const prior = current.inputVersions?.find(input => input.ticketId === ref.ticketId && input.output === ref.output);
    if (prior && prior.generation !== ref.generation) throw new PlanError('A new attempt is required to consume a replacement generation.');
    if (!prior) (current.inputVersions ??= []).push(ref);
  }
  const record = rememberConsumption(board, group.groupId, stage, consumer?.attemptId);
  stageNotice(board, db, stage, stage.groupId, 'ready', `${group.groupId} confirmed consumption of ${stageKey(stage)}.`, `/consumed/${group.groupId}`);
  return record;
}
function rememberConsumption(board: Board, groupId: string, stage: StageOutput, consumerAttemptId?: string) {
  const state = agreements(board);
  const existing = state.consumption.find(record => record.providerTicketId === stage.ticketId && record.output === stage.output &&
    record.generation === stage.generation && record.groupId === groupId && record.consumerAttemptId === consumerAttemptId);
  if (existing) return existing;
  const record: Consumption = { providerTicketId: stage.ticketId, output: stage.output, generation: stage.generation, sourceRev: stage.mainRev,
    groupId, syncedRev: logicalGroup(board, groupId).syncedRev, consumerAttemptId };
  state.consumption.push(record);
  return record;
}
/** The attempt is bound only after native startup; reading or page acknowledgement never counts as consumption. */
export function recordAttemptConsumption(board: Board, attempt: SharedAssignment) {
  if (!board.workspace) return;
  for (const ref of attempt.inputVersions ?? []) {
    const stage = board.groupAgreements?.stages.find(row => row.ticketId === ref.ticketId && row.output === ref.output && row.generation === ref.generation);
    if (stage && inputStage(board, attempt.group, ref)) rememberConsumption(board, attempt.group, stage, attempt.attemptId);
  }
}

export function withdrawOutput(board: Board, db: Database, request: { providerTicketId: string; output: string; generation: number; reason: string }) {
  groupWrite(board);
  const stage = board.groupAgreements?.stages.find(row => row.ticketId === request.providerTicketId && row.output === request.output &&
    row.generation === request.generation && !row.superseded);
  if (!stage) throw new PlanError('Withdrawal requires the current output generation.');
  invalidate(board, db, stage, nonblank(request.reason, 'Withdrawal reason'));
  invalidateInputs(board, db);
  refreshPlan(board);
  return stage;
}

export function promiseProvider(board: Board, groupId: string, promise: GroupPromise, planned = false) {
  const original = board.tickets.find(ticket => ticket.groupId === groupId && declared(ticket, promise.output));
  if (!original) return;
  const ref = resolveStageRef(board, { ticketId: original.id, output: promise.output }, planned);
  return { ticket: planTicket(board, ref.ticketId), output: ref.output!, original };
}
export function transferCommitment(board: Board, db: Database, request: { groupId: string; promiseId: string; planRev: number;
  successorTicketId: string; successorOutput?: string; reason: string }) {
  groupWrite(board);
  const group = activeGroup(board, request.groupId);
  if (group.planRev !== request.planRev) throw new PlanError(`Stale group ${group.groupId}; expected planRev ${group.planRev}.`);
  const promise = group.promises?.find(row => row.promiseId === request.promiseId);
  const provider = promise && promiseProvider(board, group.groupId, promise, true);
  const next = planTicket(board, request.successorTicketId);
  if (!provider || !promise || next.successorOf !== provider.ticket.id || provider.ticket.active || next.active || next.status === 'cancelled') {
    throw new PlanError(guidance.transferDuty);
  }
  const name = request.successorOutput ?? (declared(next, promise.output) ? promise.output : next.outputs?.length === 1 ? next.outputs[0]!.name : undefined);
  const output = name && declared(next, name);
  const affected = (board.groups ?? []).flatMap(origin => (origin.promises ?? []).flatMap(item => {
    const current = promiseProvider(board, origin.groupId, item, true);
    return current?.ticket.id === provider.ticket.id && current.output === provider.output ? [{ origin, item }] : [];
  }));
  const consumers = new Set(affected.flatMap(({ item }) => item.consumerGroupIds));
  if (!output || [...consumers].some(id => id !== next.groupId && !output.allowedGroups?.includes(id))) {
    throw new PlanError('The successor output must authorize all existing subscribers.');
  }
  assertCommitmentTransfer(board, { ticketId: provider.ticket.id, output: provider.output }, { ticketId: next.id, output: output.name });
  const usable = promiseProvider(board, group.groupId, promise);
  const previous = usable && artifact(usable.ticket, usable.output);
  const transfer: Transfer = { groupId: group.groupId, promiseId: promise.promiseId, previousTicketId: provider.ticket.id, previousOutput: provider.output,
    successorTicketId: next.id, successorOutput: output.name, affected: affected.map(({ origin, item }) => ({ groupId: origin.groupId, promiseId: item.promiseId })),
    reason: nonblank(request.reason, 'Transfer reason') };
  agreements(board).transfers.push(transfer);
  const origins = new Set(affected.map(row => row.origin));
  for (const origin of origins) origin.planRev++;
  for (const groupId of new Set([...origins].map(origin => origin.groupId).concat(next.groupId!, [...consumers]))) recordCollaborationInput(board, db, {
    kind: previous?.availableTo.includes(groupId) ? 'ready' : 'blocked', groupId, sourceGroup: next.groupId,
    key: `commitment/${group.groupId}/${promise.promiseId}/${next.id}`,
    summary: `Commitments for ${provider.output} are now assigned to ${next.id}. Existing valid inputs are preserved until replacement.`, targetRev: head(board),
  });
  invalidateInputs(board, db);
  refreshPlan(board);
  return transfer;
}

function issueAt(board: Board, issueId: string, version?: number) {
  const issue = board.groupAgreements?.issues.find(row => row.issueId === issueId);
  if (!issue || issue.version !== version || issue.decision) throw new PlanError(guidance.currentAgreement);
  return issue;
}
function issueNotice(board: Board, db: Database, issue: Issue, sourceGroup: string, kind: 'ready' | 'blocked', summary: string) {
  for (const groupId of issue.groupIds) recordCollaborationInput(board, db, { kind, groupId, sourceGroup,
    key: `issue/${issue.issueId}/${issue.version}`, summary, targetRev: head(board) });
}
export function proposeAgreement(board: Board, db: Database, claim: SharedAssignment, request: { issueId?: string; expectedVersion?: number;
  groupIds?: string[]; kind?: Issue['kind']; proposal: string; evidence?: string[]; affectedRefs?: MilestoneRef[]; contactTicketId?: string }) {
  groupWrite(board);
  const author = requireActiveAttempt(board, claim, claim.sid ?? '');
  const existing = request.issueId ? issueAt(board, request.issueId, request.expectedVersion) : undefined;
  const groupIds = existing?.groupIds ?? [...new Set([author.group, ...request.groupIds ?? []])];
  if (!groupIds.includes(author.group)) throw new PlanError('You are not a participant in this issue.');
  for (const groupId of groupIds) activeGroup(board, groupId);
  const affectedRefs = request.affectedRefs ?? [];
  for (const ref of affectedRefs) {
    const provider = planTicket(board, ref.ticketId);
    if (!groupIds.includes(provider.groupId!) || (ref.output && !declared(provider, ref.output))) {
      throw new PlanError('An affected reference must belong to a participating group and declared output.');
    }
  }
  const contact = request.contactTicketId && planTicket(board, request.contactTicketId);
  if (contact && (!groupIds.includes(contact.groupId!) || existing)) throw new PlanError(guidance.assignContact);
  const proposal = { groupId: author.group, participant: author.member, proposal: nonblank(request.proposal, 'Proposal'),
    evidence: (request.evidence ?? []).map(item => nonblank(item, 'Evidence reference')) };
  const issue: Issue = existing ?? { issueId: crypto.randomUUID(), version: 0, groupIds, kind: request.kind ?? 'agreement',
    openedBy: author.member, contactTicketId: contact ? contact.id : undefined, proposals: [], affectedRefs: [] };
  issue.proposals.push(proposal);
  issue.affectedRefs.push(...affectedRefs);
  issue.version++;
  if (!existing) agreements(board).issues.push(issue);
  issueNotice(board, db, issue, author.group, 'blocked', `Open ${issue.kind} ${issue.issueId} awaits a decision or response.`);
  return issue;
}
export function confirmAgreement(board: Board, db: Database, claim: SharedAssignment | undefined,
  request: { issueId: string; expectedVersion: number; decision: 'accept' | 'decline'; reason: string }) {
  groupWrite(board);
  const issue = issueAt(board, request.issueId, request.expectedVersion);
  const author = claim && requireActiveAttempt(board, claim, claim.sid ?? '');
  const owner = logicalGroup(board, issue.groupIds[0]!).integrationOwner;
  const external = issue.affectedRefs.some(ref => {
    const ticket = planTicket(board, ref.ticketId);
    return !ref.output || !!declared(ticket, ref.output)?.allowedGroups?.length;
  });
  if (author && (issue.groupIds.length !== 1 || author.group !== issue.groupIds[0] || external || !owner ||
      owner !== author.id && owner !== `${author.id}/${author.phase}` &&
      owner.toLowerCase() !== author.member.toLowerCase() && owner.toLowerCase() !== teamMemberName(author.member).toLowerCase())) {
    throw new PlanError('Only the coordinator can decide a cross-group or public contract; an internal decision needs delegated authority.');
  }
  issue.decision = { verdict: request.decision, by: author?.member ?? 'coordinator', reason: nonblank(request.reason, 'Decision reason') };
  issue.version++;
  issueNotice(board, db, issue, issue.groupIds[0]!, 'ready', `${issue.kind} ${issue.issueId} was ${request.decision === 'accept' ? 'accepted' : 'declined'}.`);
  return issue;
}
export function reassignAgreement(board: Board, db: Database, request: { issueId: string; expectedVersion: number; ticketId: string }) {
  groupWrite(board);
  const issue = issueAt(board, request.issueId, request.expectedVersion);
  const ticket = planTicket(board, request.ticketId);
  if (!ticket.groupId || !issue.groupIds.includes(ticket.groupId) || ticket.status === 'cancelled') throw new PlanError(guidance.chooseDuty);
  issue.contactTicketId = ticket.id;
  issue.version++;
  issueNotice(board, db, issue, ticket.groupId, 'blocked', `${issue.kind} ${issue.issueId} now follows duty ${ticket.id}.`);
  return issue;
}

export function agreementProjection(board: Board, ownGroup?: string) {
  const state = board.groupAgreements;
  return {
    issues: (state?.issues ?? []).filter(issue => !ownGroup || issue.groupIds.includes(ownGroup)).map(issue => {
      const { proposals, decision, openedBy, ...fields } = issue;
      const contact = issue.contactTicketId && board.tickets.find(ticket => ticket.id === issue.contactTicketId);
      return { ...fields, openedBy: teamMemberName(openedBy), contact: contact ? contact.active ? teamMemberName(contact.active.member) : contact.id : undefined,
        proposals: proposals.map(({ participant, ...p }) => ({
          ...(!ownGroup || p.groupId === ownGroup ? p : { groupId: p.groupId, proposal: p.proposal }), participant: teamMemberName(participant),
        })),
        decision: decision && { ...(!ownGroup || issue.groupIds.length === 1 ? decision : { verdict: decision.verdict }),
          by: teamMemberName(decision.by) } };
    }),
    stages: (state?.stages ?? []).map(({ evidence, paths, conditions, inputs, ...row }) => ({ ...row,
      ...(!ownGroup || ownGroup === row.groupId ? { evidence, paths, conditions, inputs } : {}),
      ...(ownGroup && ownGroup !== row.groupId && row.superseded ? { superseded: { mainRev: row.superseded.mainRev } } : {}),
    })),
    consumption: state?.consumption ?? [],
    transfers: (state?.transfers ?? []).map(({ reason, ...row }) => ({ ...row, ...(!ownGroup || ownGroup === row.groupId ? { reason } : {}) })),
  };
}
