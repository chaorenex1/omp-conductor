import guidance from '../../prompts/guidance.json';
import type { Database } from 'bun:sqlite';
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from '@oh-my-pi/pi-coding-agent';
import {
  agreementProjection, confirmAgreement, consumeOutput, groupsProjection, proposeAgreement, reassignAgreement, requestGroupReview,
  submitGroup, transferCommitment, withdrawOutput,
} from '../planning/agreements.ts';
import { boardResponse } from './board-response.ts';
import { cancelTicketWithDrafts } from '../collaboration/cancel-drafts.ts';
import { ContributionError } from '../workspace/checkpoints.ts';
import { ackCollaboration, collaborationPage } from '../collaboration/collaboration.ts';
import { assignDiagnosis, feedbackStatus } from '../planning/control.ts';
import { confirmContributionSelection } from '../collaboration/contributions.ts';
import { deliveryStatus } from '../delivery/delivery.ts';
import { response } from './response.ts';
import { freezeStatus } from '../delivery/freeze.ts';
import { commitment } from '../planning/group-checks.ts';
import type { Assignment, Board, Ticket } from '../planning/model.ts';
import {
  createPlanGroup, createPlanTicket, discardPlanGroup, logicalGroup, pausePlanGroup, PlanError,
  planCoverage, planWaits, readyPlan, revisePlanGroup, revisePlanTicket, teamMemberName, unblockPlanTicket,
  type LogicalGroup, type PlanBlocker, type SharedAssignment,
} from '../planning/plan.ts';
import { prompt } from '../resources/prompts.ts';
import { toolDisplay } from '../ui/tool-renderer.ts';
import { workspaceReceiptDetails } from './receipt.ts';
import { designateSyncResolver, resolveSync } from '../collaboration/sync.ts';
import type { Workspace } from '../workspace/workspace.ts';
import type { WorkspaceLease, WorkspaceStore } from '../storage/workspace-store.ts';

type Zod = ExtensionAPI['zod'];
interface PlanActor { actorSid: string; member?: string; groupId?: string; attempt?: SharedAssignment }
interface PlanTools {
  store(ctx: ExtensionContext): WorkspaceStore;
  authorize(ctx: ExtensionContext, access: 'read' | 'write', board: Board): PlanActor;
  workspace?(ctx: ExtensionContext): Workspace | undefined;
  lease?(ctx: ExtensionContext): WorkspaceLease;
}

export function goalPlanSchema(z: Zod) {
  return z.object({ text: z.string(), constraints: z.array(z.string()).optional(), exclusions: z.array(z.string()).optional(),
    conditions: z.array(z.object({ id: z.string(), text: z.string(), required: z.boolean().optional(), priority: z.number().int().optional(),
      disputed: z.boolean().optional() })), openIssues: z.array(z.string()).optional() });
}

function publicAttempt(attempt: Assignment) {
  const { id, member, group, cwd, state, attemptId, version, generation } = attempt;
  return { id, member: teamMemberName(member), group, cwd, state, attemptId, version, generation };
}
function publicTicketSummary(ticket: Ticket) {
  return { id: ticket.id, groupId: ticket.groupId, status: ticket.status,
    member: ticket.active && teamMemberName(ticket.active.member) };
}
function publicGroup(group: LogicalGroup, board: Board) {
  const { groupId, name, purpose, covers, required, integrationOwner, criteria, milestones, promises, state, charterRev, planRev,
    source, syncedRev, head, mountGeneration, workRev, checkpointId, members, reason } = group;
  const tickets = board.tickets.filter(t => t.groupId === groupId);
  const view = group.view;
  const cwd = view && view.epoch === board.workspace?.runEpoch && view.generation === mountGeneration ? view.cwd : undefined;
  return { groupId, name, purpose, covers, required, integrationOwner, criteria, milestones, state, charterRev, planRev,
    source, syncedRev, head, mountGeneration, workRev, checkpointId, cwd, reason,
    members: members.map(({ dutyId, ticketId, attemptId, member, joinedSeq, leftSeq, successors }) => ({
      dutyId, ticketId, attemptId, member: teamMemberName(member), joinedSeq, leftSeq,
      successors: successors?.map(entry => ({ ticketId: entry.ticketId, member: teamMemberName(entry.member) })),
    })),
    ticketIds: tickets.map(t => t.id), active: tickets.flatMap(t => t.active ? [publicAttempt(t.active)] : []),
    promises: (promises ?? []).map(promise => commitment(board, group, promise)),
    incoming: (board.groups ?? []).flatMap(g => (g.promises ?? []).filter(p => p.consumerGroupIds.includes(groupId))
      .map(promise => commitment(board, g, promise))),
    decisions: group.decisions, openIssues: group.openIssues, exclusions: group.exclusions };
}
function publicTicket(ticket: Ticket) {
  const { id, name, title, groupId, status, version, reason, access, phase, priority, required,
    covers, depends, edges, outputs, criteria, active, history, successorOf, planArtifacts, submissionCheck } = ticket;
  return { id, name, title, group: groupId, groupId, status, version, reason,
    access, awaitSnapshot: phase === 'review' || phase === 'verify', priority, required,
    covers, depends, edges, outputs, criteria, successorOf, planArtifacts, submissionCheck,
    active: active && publicAttempt(active), history: history.map(entry => ({ ...publicAttempt(entry), reason: entry.reason, report: entry.report })),
    brief: ticket.brief, resources: ticket.resources, inputs: ticket.inputs, generated: ticket.generated, sharedResources: ticket.sharedResources };
}
function actorGroup(board: Board, actor: PlanActor) {
  return actor.groupId ?? board.tickets.find(ticket => ticket.active?.sid === actor.actorSid ||
    ticket.history.some(entry => entry.sid === actor.actorSid))?.groupId;
}

function publicWaits(board: Board, ownGroup: string | undefined) {
  const waits = planWaits(board);
  if (!ownGroup) return waits;
  // Expert-provided blocker summaries can contain paths, including inside another duty's wait chain.
  const redact = (items: PlanBlocker[]) => items.map(item => item.reasonGroup && item.reasonGroup !== ownGroup
    ? { ...item, reason: 'The responsible group reported a blocker.' } : item);
  return waits.map(wait => ({ ...wait, blockers: redact(wait.blockers), chain: redact(wait.chain) }));
}

function publicWorkspace(board: Board) {
  if (!board.workspace) return;
  const { goalId, mode, runEpoch, goalRev, baselineId, head, targetRef, coordinatorMember } = board.workspace;
  return { goalId, mode, runEpoch, goalRev, baselineId, head, targetRef, coordinatorMember };
}

export function planToolBlocker(error: unknown) {
  if (error instanceof PlanError) return { ...response({ state: 'blocked', message: error.message, blockers: error.blockers,
    nextActions: [...new Set(error.blockers.map(item => item.nextAction))] }), isError: true };
  if (error instanceof ContributionError) return { ...response({ state: 'blocked', code: error.code, message: error.message,
    evidence: error.evidence }), isError: true };
  throw error;
}

function issueReceipt(board: Board, issueId: string, ownGroup?: string) {
  return { issue: agreementProjection(board, ownGroup).issues.find(row => row.issueId === issueId) };
}

function scopedGroups(board: Board, ownGroup?: string, groupId?: string) {
  const { groups, issues, stages, consumption, transfers } = groupsProjection(board, ownGroup);
  const scope = groupId ?? ownGroup;
  const inScope = (id: string) => !scope || scope === id;
  const local = (id: string) => inScope(id) && (!ownGroup || ownGroup === id);
  return {
    groups: groups.filter(group => inScope(group.groupId)).map(group => ownGroup && ownGroup !== group.groupId
      ? { groupId: group.groupId, phase: group.phase } : group),
    issues: issues.filter(issue => !scope || issue.groupIds.includes(scope)),
    stages: stages.filter(stage => local(stage.groupId) || (!groupId && ownGroup && board.tickets.some(ticket =>
      ticket.groupId === ownGroup && [...ticket.inputs ?? [], ...ticket.edges?.filter(edge => edge.kind !== 'exclusive') ?? []]
        .some(ref => ref.ticketId === stage.ticketId && ref.output === stage.output)))),
    consumption: consumption.filter(item => local(item.groupId)),
    transfers: transfers.filter(item => local(item.groupId)),
  };
}

export function registerPlanTools(pi: ExtensionAPI, options: PlanTools) {
  const { zod: z } = pi;
  const strings = z.array(z.string());
  const revision = z.number().int().positive();
  const decisionList = strings.optional();
  const groupId = z.string().optional();
  const planActions = ['create', 'revise', 'pause', 'resume', 'discard'] as const;
  const groupFields = {
    name: z.string().optional(), groupId,
    planRev: z.number().int().positive().optional(), from: z.string().nullable().optional(), at: z.string().nullable().optional(),
    reason: z.string().nullable().optional(), purpose: z.string().optional(), exclusions: decisionList,
    covers: decisionList, required: z.boolean().optional(), integrationOwner: z.string().optional(),
    criteria: decisionList, milestones: decisionList, decisions: decisionList, openIssues: decisionList,
    promises: z.array(z.object({ promiseId: z.string(), output: z.string(), consumerGroupIds: z.array(z.string()),
      contactDuty: z.string(), neededAt: z.string(), acceptance: z.string() })).optional(),
  };
  const link = { ticketId: z.string(), output: z.string().optional(), generation: revision.optional() };
  const groupRef = { groupId: z.string(), planRev: revision };
  const outputRef = { providerTicketId: z.string(), output: z.string(), generation: revision };
  const issueRef = { issueId: z.string(), expectedVersion: revision };
  const checks = z.array(z.object({ criterion: z.string(), check: z.string() }).strict()).optional();
  const kind = z.enum(['agreement', 'question']).optional();
  const decision = z.enum(['accept', 'decline']);
  const choice = z.enum(['mainline', 'local', 'custom']);
  const replacement = z.union([z.string(), strings]).optional();
  const cursor = z.number().int().nonnegative();
  const affectedRefs = z.array(z.object(link).strict()).optional();
  const groupAction = z.union([
    z.object({ action: z.enum(planActions), ...groupFields }).strict(),
    z.object({ action: z.literal('submit'), ...groupRef }).strict(),
    z.object({ action: z.literal('review'), ...groupRef, ticketId: z.string(), criteria: strings, producerTicketIds: strings, checks }).strict(),
    z.object({ action: z.literal('propose'), issueId: issueRef.issueId.optional(), expectedVersion: revision.optional(),
      groupIds: decisionList, kind, proposal: z.string(), evidence: decisionList, affectedRefs, contactTicketId: z.string().optional() }).strict(),
    z.object({ action: z.literal('confirm'), ...issueRef, decision, reason: z.string() }).strict(),
    z.object({ action: z.literal('reassign'), ...issueRef, ticketId: z.string() }).strict(),
    z.object({ action: z.literal('consume'), groupId: z.string(), ...outputRef }).strict(),
    z.object({ action: z.literal('withdraw'), ...outputRef, reason: z.string() }).strict(),
    z.object({ action: z.literal('transfer'), ...groupRef, promiseId: z.string(), successorTicketId: z.string(),
      successorOutput: z.string().optional(), reason: z.string() }).strict(),
    z.object({ action: z.literal('ack'), cursor }).strict(),
    z.object({ action: z.literal('confirmChanges'), selectionId: z.string(), changeIds: strings }).strict(),
    z.object({ action: z.literal('resolve'), resolution: z.literal('designate'), conflictId: z.string(), attemptId: z.string() }).strict(),
    z.object({ action: z.literal('resolve'), resolution: z.literal('propose'), conflictId: z.string(),
      choice, replacement }).strict(),
    z.object({ action: z.literal('resolve'), resolution: z.enum(['confirm', 'apply']), decisionId: z.string() }).strict(),
  ]);
  // Native providers require an object at the wire root. Check the tagged action locally before dispatch.
  const group = z.object({
    action: z.enum([...planActions, 'submit', 'review', 'propose', 'confirm', 'reassign', 'consume',
      'withdraw', 'transfer', 'ack', 'confirmChanges', 'resolve'] as const), ...groupFields,
    ticketId: z.string().optional(), producerTicketIds: decisionList, checks, issueId: issueRef.issueId.optional(),
    expectedVersion: revision.optional(), groupIds: decisionList, kind, proposal: z.string().optional(), evidence: decisionList,
    affectedRefs, contactTicketId: z.string().optional(), decision: decision.optional(),
    providerTicketId: outputRef.providerTicketId.optional(), output: outputRef.output.optional(), generation: revision.optional(),
    promiseId: z.string().optional(), successorTicketId: z.string().optional(), successorOutput: z.string().optional(),
    cursor: cursor.optional(), selectionId: z.string().optional(), changeIds: decisionList,
    resolution: z.enum(['designate', 'propose', 'confirm', 'apply']).optional(),
    conflictId: z.string().optional(), attemptId: z.string().optional(), decisionId: z.string().optional(), choice: choice.optional(), replacement,
  }).strict();
  const milestoneRef = z.object(link).strict();
  const spec = z.object({ name: z.string(), group: z.string().optional(), groupId, title: z.string(), brief: z.string(),
    access: z.enum(['inspect', 'produce']), awaitSnapshot: z.boolean().optional(),
    criteria: strings, resources: strings, depends: decisionList, covers: decisionList,
    inputs: z.array(milestoneRef).optional(), generated: decisionList, sharedResources: decisionList,
    edges: z.array(z.union([z.object({ ...link, kind: z.enum(['start', 'accept', 'observe']) }).strict(),
      z.object({ kind: z.literal('exclusive'), resource: z.string() }).strict()])).optional(),
    outputs: z.array(z.object({ name: z.string(), paths: strings, prerequisites: z.array(milestoneRef).optional(),
      criteria: decisionList, allowedGroups: decisionList }).strict()).optional(),
    integrator: z.string().optional(), priority: z.number().int().optional(), required: z.boolean().optional(),
    decisionRefs: decisionList, blockedByDecisions: decisionList, successorOf: z.string().optional(),
    submissionCheck: z.string().optional(),
  }).strict();
  const ticket = z.object({ action: z.enum(['create', 'revise', 'unblock', 'cancel', 'diagnose']),
    id: z.string().optional(), version: revision.optional(), spec: spec.optional(), reason: z.string().nullable().optional() }).strict();
  // Keep continuation fields off the startup schema, even for providers that fill every optional property.
  const selectors = { id: z.string().optional(), groupId };
  const board = z.object({ action: z.literal('view').optional(), ...selectors }).strict();
  const query = z.object({ action: z.enum(['view', 'receipt', 'changes', 'diff', 'inputs', 'disputes']).optional(),
    ...selectors, attemptId: z.string().optional(), key: z.string().optional(),
    view: z.enum(['changes', 'diff', 'inputs', 'disputes']).optional(),
    cursor: z.number().int().nonnegative().optional(), limit: z.number().int().positive().max(50).optional(),
    detailPath: z.array(z.union([z.string(), z.number().int().nonnegative()])).optional(),
    detailOffset: z.number().int().nonnegative().optional(), detailVersion: z.string().regex(/^[0-9a-f]{64}$/).optional() }).strict();
  const todo = z.object({ action: z.literal('view').optional(), op: z.literal('view').optional(), groupId, group: z.string().optional(),
    member: z.string().optional(), id: z.string().optional(), ticket: z.string().optional() });

  function coordinator(ctx: ExtensionContext, before: Board) {
    const actor = options.authorize(ctx, 'write', before);
    const workspace = before.workspace;
    if (!workspace || !actor.actorSid || actor.actorSid !== workspace.coordinator?.session) throw new Error('Only the current coordinator may change the plan.');
    return { goalId: workspace.goalId, runEpoch: workspace.runEpoch, actorSid: actor.actorSid };
  }

  function lease(ctx: ExtensionContext, store: WorkspaceStore, before: Board) {
    coordinator(ctx, before);
    const current = options.lease?.(ctx);
    if (!current) throw new Error('A current workspace lease is required.');
    store.assertLease(current);
    return current;
  }

  function mutate(ctx: ExtensionContext, key: string, tool: string, input: unknown, change: (board: Board, db: Database) => object) {
    const store = options.store(ctx);
    const identity = coordinator(ctx, store.view());
    try {
      return response(store.applyPlan(identity, key, { tool, input }, (state, db) => ({
        state: 'accepted', receipt: { attemptId: 'coordinator', key }, blockers: [], nextActions: [], ...change(state, db),
      }), (value, revision) => ({ ...value, revision })));
    } catch (error) { return planToolBlocker(error); }
  }

  function expertMutation(store: WorkspaceStore, before: Board, actor: PlanActor, key: string, input: unknown,
    change: (board: Board, db: Database, attempt: SharedAssignment) => object) {
    const attempt = actor.attempt;
    if (!attempt || !before.workspace) throw new Error('Only an admitted expert may perform this action.');
    const intent = { kind: 'handoff' as const, goalId: before.workspace.goalId, runEpoch: attempt.runEpoch, actorSid: actor.actorSid,
      expectedRevision: before.workspace.goalRev, attemptId: attempt.attemptId, authRev: attempt.authRev,
      mountGeneration: attempt.generation, rootIdentity: attempt.rootIdentity, opKey: key };
    const receipt = store.applyHandoff(intent, { tool: 'group', input }, (board, db) => change(board, db, attempt));
    return response({ state: 'accepted', revision: receipt.publishedRevision, receipt: { attemptId: attempt.attemptId, key },
      blockers: [], nextActions: [], ...receipt.result as object });
  }

  pi.registerTool<typeof group>({
    name: 'group', label: prompt('tools/group-label'), loadMode: 'essential', approval: 'write', strict: false, parameters: group,
    description: prompt('tools/group'),
    ...toolDisplay('group'),
    async execute(call, args, signal, _update, ctx) {
      const input = groupAction.parse(args);
      if (input.action !== 'create' && input.action !== 'revise' && input.action !== 'pause' &&
          input.action !== 'resume' && input.action !== 'discard') {
        const store = options.store(ctx);
        const before = store.view();
        try {
          switch (input.action) {
            case 'review': {
              const actor = coordinator(ctx, before);
              const review = requestGroupReview(store, actor, call, input);
              return response({ ...review, revision: store.receipt(actor, 'coordinator', call)!.publishedRevision,
                receipt: { attemptId: 'coordinator', key: call }, blockers: [],
                nextActions: [prompt('events/dispatch-pinned-review', { ticketId: review.ticketId })] });
            }
            case 'submit':
              return mutate(ctx, call, 'group', input, (state, db) => submitGroup(state, db, input));
            case 'transfer':
              return mutate(ctx, call, 'group', input, (state, db) => ({ transfer: transferCommitment(state, db, input) }));
            case 'withdraw':
              return mutate(ctx, call, 'group', input, (state, db) => ({ output: withdrawOutput(state, db, input) }));
            case 'reassign':
              return mutate(ctx, call, 'group', input, (state, db) =>
                issueReceipt(state, reassignAgreement(state, db, input).issueId));
            case 'resolve':
              if (input.resolution === 'designate') {
                designateSyncResolver(store, lease(ctx, store, before), input.conflictId, input.attemptId);
                return response({ state: 'accepted', conflictId: input.conflictId, resolverAttemptId: input.attemptId });
              }
              break;
          }
          const actor = options.authorize(ctx, 'read', before);
          switch (input.action) {
            case 'confirm':
              if (!actor.attempt) return mutate(ctx, call, 'group', input, (state, db) =>
                issueReceipt(state, confirmAgreement(state, db, undefined, input).issueId));
              return expertMutation(store, before, actor, call, input, (state, db, attempt) =>
                issueReceipt(state, confirmAgreement(state, db, attempt, input).issueId, attempt.group));
            case 'consume':
              if (!actor.attempt) return mutate(ctx, call, 'group', input, (state, db) => ({ input: consumeOutput(state, db, undefined, input) }));
              return expertMutation(store, before, actor, call, input, (state, db, attempt) => ({ input: consumeOutput(state, db, attempt, input) }));
            case 'propose':
              return expertMutation(store, before, actor, call, input, (state, db, attempt) =>
                issueReceipt(state, proposeAgreement(state, db, attempt, input).issueId, attempt.group));
            case 'confirmChanges':
              return expertMutation(store, before, actor, call, input, (state, db, attempt) => ({
                confirmation: confirmContributionSelection(state, db, attempt, input.selectionId, input.changeIds),
              }));
            case 'ack':
              if (!actor.attempt) throw new Error('Only the inbox owner may acknowledge its notices.');
              return response({ state: 'accepted', ...ackCollaboration(store, actor.attempt, input.cursor) });
            case 'resolve': {
              if (!actor.attempt) throw new Error('An affected expert must resolve the sync conflict.');
              const workspace = options.workspace?.(ctx);
              if (!workspace) throw new Error('Sync resolution requires the admitted mounted branch.');
              const request = input.resolution === 'propose' ? { action: input.resolution, conflictId: input.conflictId,
                choice: input.choice, replacement: input.replacement } : { action: input.resolution, decisionId: input.decisionId };
              return response(await resolveSync(store, workspace, actor.attempt, request, signal));
            }
            default:
              throw new Error('Unsupported group action.');
          }
        } catch (error) { return planToolBlocker(error); }
      }
      return mutate(ctx, call, 'group', input, (state, db) => {
        const { action, name, groupId, planRev, from, at, reason, ...definition } = input;
        let result: LogicalGroup;
        if (action === 'create') {
          if (!name && !groupId) throw new PlanError(guidance.groupName);
          if (name && groupId && name !== groupId) throw new PlanError('At creation the group name is its branch ID.');
          result = createPlanGroup(state, name ?? groupId!, definition, from ?? undefined, at ?? undefined);
        } else {
          const id = groupId ?? name;
          if (!id) throw new PlanError(guidance.groupId);
          if (action === 'revise') result = revisePlanGroup(state, id, planRev, definition, groupId ? name : undefined);
          else if (action === 'discard') result = discardPlanGroup(state, id, planRev, reason ?? '', db);
          else result = pausePlanGroup(state, id, planRev, action === 'pause');
        }
        return { group: publicGroup(result, state) };
      });
    },
  });
  pi.registerTool<typeof ticket>({
    name: 'ticket', label: prompt('tools/ticket-label'), loadMode: 'essential', approval: 'write', strict: false, parameters: ticket,
    description: prompt('tools/ticket'),
    ...toolDisplay('ticket'),
    async execute(call, input, signal, _update, ctx) {
      if (input.action === 'cancel') {
        const store = options.store(ctx);
        const current = lease(ctx, store, store.view());
        try {
          if (!input.id || input.version === undefined || !input.reason?.trim()) throw new PlanError(guidance.cancelTicket);
          return response(await cancelTicketWithDrafts(store, options.workspace?.(ctx), current,
            { opKey: call, ticketId: input.id, version: input.version, reason: input.reason }, signal));
        } catch (error) { return planToolBlocker(error); }
      }
      return mutate(ctx, call, 'ticket', input, state => {
        const { action, id, version, spec, reason } = input;
        if (action !== 'create' && !id) throw new PlanError(guidance.ticketId);
        if (action === 'unblock') return { ticket: publicTicket(unblockPlanTicket(state, id!, version, reason ?? '')) };
        if (!spec) throw new PlanError(guidance.ticketSpec);
        const { groupId, awaitSnapshot, ...definition } = spec;
        if (definition.group && groupId && definition.group !== groupId) throw new PlanError('Ticket group and groupId disagree.');
        if (awaitSnapshot && definition.access !== 'inspect') throw new PlanError('Only read-only (inspect) tickets may set awaitSnapshot.');
        const normalized = { ...definition, group: groupId ?? definition.group, depends: definition.depends ?? [],
          phase: awaitSnapshot ? 'review' as const : undefined };
        if (action === 'diagnose') {
          if (version === undefined || definition.access !== 'inspect') throw new PlanError(guidance.diagnosisSpec);
          if (awaitSnapshot) throw new PlanError('Diagnosis is an independent inspection; omit awaitSnapshot.');
          const diagnostic = createPlanTicket(state, normalized);
          const diagnosis = assignDiagnosis(state, { ticketId: id!, version, diagnosticTicketId: diagnostic.id });
          return { id: diagnostic.id, ticket: publicTicket(diagnostic), diagnosis };
        }
        const result = action === 'create' ? createPlanTicket(state, normalized)
          : revisePlanTicket(state, id!, version, normalized);
        return { id: result.id, ticket: publicTicket(result) };
      });
    },
  });
  const readBoard: ToolDefinition<typeof query>['execute'] = async (_call, input, _signal, _update, ctx) => {
    const { action, id, attemptId, key, view, cursor, limit, detailPath, detailOffset, detailVersion } = input;
    const groupId = input.groupId || undefined;
    const detail = { detailPath, detailOffset, detailVersion };
    const store = options.store(ctx);
    const initial = store.view();
    if (action === 'receipt') {
      const actor = options.authorize(ctx, 'read', initial);
      const ws = initial.workspace;
      if (!ws || !attemptId || !key) throw new Error('A recorded goal, attemptId and operation key are required for a receipt.');
      const receipt = store.receipt({ goalId: ws.goalId, runEpoch: ws.runEpoch, actorSid: actor.actorSid }, attemptId, key);
      const result = receipt ? { receipt: { attemptId, key, state: receipt.state, kind: receipt.kind,
        result: workspaceReceiptDetails(store, receipt),
        publishedRevision: receipt.publishedRevision } } : { receipt: null };
      return boardResponse(result, detail);
    }
    const project = (state: Board, db?: Database) => {
      const actor = options.authorize(ctx, 'read', state);
      const assignedGroup = actorGroup(state, actor);
      const canRead = (scope: string | undefined) => !assignedGroup || assignedGroup === scope;
      const canSupervise = !assignedGroup && !actor.attempt && (actor.actorSid === state.workspace?.coordinator?.session ||
        ctx.agent.kind === 'main' && ctx.agent.depth === 0);
      if (groupId) logicalGroup(state, groupId);
      const actionView = action !== 'view' ? action : undefined;
      if (view && actionView && view !== actionView) throw new Error('Board action and view disagree.');
      if (assignedGroup && !actor.attempt) throw new Error('An admitted attempt is required to view a branch.');
      const page = { attempt: actor.attempt, groupId, view: view ?? actionView, cursor, limit };
      if (page.view || cursor !== undefined || limit !== undefined) return boardResponse(collaborationPage(state, db, page), detail);
      const scope = groupId ?? assignedGroup;
      const selected = state.tickets.filter(ticket => (!id || ticket.id === id) && (!scope || ticket.groupId === scope) &&
        (id || groupId || state.closed || ticket.status !== 'done' && ticket.status !== 'cancelled'));
      const waits = publicWaits(state, assignedGroup);
      return boardResponse({ goal: state.goal, paused: state.paused, closed: state.closed, workspace: publicWorkspace(state),
        ...(canSupervise ? { supervision: state.supervision } : {}),
        goalPlan: assignedGroup ? undefined : state.goalPlan, decisions: assignedGroup ? undefined : state.control?.decisions ?? state.decisions,
        groups: (state.groups ?? []).filter(group => !scope || group.groupId === scope).map(group => canRead(group.groupId)
          ? publicGroup(group, state) : { groupId: group.groupId, name: group.name, state: group.state }),
        tickets: selected.map(ticket => canRead(ticket.groupId) ? publicTicket(ticket) : publicTicketSummary(ticket)),
        ready: readyPlan(state).filter(ticket => !scope || ticket.groupId === scope).map(ticket => ticket.id),
        coverage: planCoverage(state), blockers: waits.filter(wait => selected.some(ticket => ticket.id === wait.id)),
        collaboration: groupId && !canRead(groupId) ? undefined : collaborationPage(state, db, page),
        groupProgress: scopedGroups(state, assignedGroup, groupId), controlMode: state.control?.mode,
        feedback: assignedGroup ? undefined : feedbackStatus(state).filter(row => !row.replied),
        freeze: assignedGroup ? undefined : freezeStatus(state), delivery: assignedGroup ? undefined : deliveryStatus(state),
        recovery: assignedGroup ? undefined : state.publicationPending }, detail);
    };
    return initial.workspace ? store.read(project) : project(initial);
  };

  pi.registerTool<typeof board>({
    name: 'board', label: prompt('tools/board-label'), loadMode: 'essential', approval: 'read', strict: false, parameters: board,
    description: prompt('tools/board'),
    ...toolDisplay('board'),
    execute: readBoard,
  });
  pi.registerTool<typeof query>({
    name: 'board_query', label: prompt('tools/board-query-label'), loadMode: 'essential', approval: 'read', strict: false, parameters: query,
    description: prompt('tools/board-query', { detailInstructions: prompt('events/board-detail-instructions') }),
    ...toolDisplay('board_query'),
    execute: readBoard,
  });
  pi.registerTool<typeof todo>({
    name: 'team_todo', label: prompt('tools/team-todo-label'), loadMode: 'essential', approval: 'read', strict: false, parameters: todo,
    description: prompt('tools/team-todo'),
    ...toolDisplay('team_todo'),
    async execute(_call, input, _signal, _update, ctx) {
      const state = options.store(ctx).view();
      const actor = options.authorize(ctx, 'read', state);
      const ownGroup = actorGroup(state, actor);
      const groupId = input.groupId ?? input.group ?? (input.member ? undefined : ownGroup);
      const id = input.id ?? input.ticket;
      const waits = publicWaits(state, ownGroup);
      const matchesMember = (member: string) => teamMemberName(member) === input.member;
      const scoped = (state.groups ?? []).filter(g => (!groupId || g.groupId === groupId) &&
        (!input.member || g.members.some(member => matchesMember(member.member))));
      const tickets = state.tickets.filter(t => scoped.some(g => g.groupId === t.groupId) && (!id || t.id === id) &&
        (!input.member || t.active && matchesMember(t.active.member) || t.history.some(h => matchesMember(h.member))));
      return response({ coordinator: ownGroup ? undefined : { ready: readyPlan(state).map(t => t.id), coverage: planCoverage(state) },
        groups: scoped.map(g => ownGroup && ownGroup !== g.groupId
          ? { groupId: g.groupId, name: g.name, state: g.state } : publicGroup(g, state)),
        duties: tickets.map(t => ownGroup && ownGroup !== t.groupId
          ? publicTicketSummary(t) : { ...publicTicket(t), wait: waits.find(w => w.id === t.id) }) });
    },
  });
}
