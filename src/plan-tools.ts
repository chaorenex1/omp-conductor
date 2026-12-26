import type { Database } from 'bun:sqlite';
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import {
  agreementProjection, confirmAgreement, consumeOutput, groupsProjection, proposeAgreement, reassignAgreement, requestGroupReview,
  submitGroup, transferCommitment, withdrawOutput,
} from './agreements.ts';
import { boardResponse } from './board-response.ts';
import { cancelTicketWithDrafts } from './cancel-drafts.ts';
import { ContributionError } from './checkpoints.ts';
import { ackCollaboration, collaborationPage } from './collaboration.ts';
import { assignDiagnosis, feedbackStatus } from './control.ts';
import { confirmContributionSelection } from './contributions.ts';
import { deliveryStatus } from './delivery.ts';
import { response } from './dispatch.ts';
import { freezeStatus } from './freeze.ts';
import { commitment } from './group-checks.ts';
import type { Assignment, Board, Ticket } from './model.ts';
import {
  cancelPlanTicket, createPlanGroup, createPlanTicket, discardPlanGroup, logicalGroup, pausePlanGroup, PlanError,
  planCoverage, planWaits, readyPlan, revisePlanGroup, revisePlanTicket, unblockPlanTicket,
  type GroupPromise, type LogicalGroup, type PlanBlocker, type SharedAssignment,
} from './plan.ts';
import { workspaceReceiptDetails } from './shared-receipt.ts';
import { designateSyncResolver, resolveSync } from './sync.ts';
import type { Workspace } from './workspace.ts';
import type { WorkspaceLease, WorkspaceStore } from './workspace-store.ts';

type Zod = ExtensionAPI['zod'];
type PlanRoles = Readonly<Record<string, unknown>> | undefined;
interface PlanActor { actorSid: string; member?: string; groupId?: string; attempt?: SharedAssignment }
interface PlanTools {
  store(ctx: ExtensionContext): WorkspaceStore;
  authorize(ctx: ExtensionContext, access: 'read' | 'write', board: Board): PlanActor;
  roles(): PlanRoles;
  p1Enabled?: boolean;
  workspace?(ctx: ExtensionContext): Workspace | undefined;
  lease?(ctx: ExtensionContext): WorkspaceLease;
}
const summary = /^[A-Z][A-Za-z0-9]{0,23}$/;

export function goalPlanSchema(z: Zod) {
  return z.object({ text: z.string(), constraints: z.array(z.string()).optional(), exclusions: z.array(z.string()).optional(),
    conditions: z.array(z.object({ id: z.string(), text: z.string(), required: z.boolean().optional(), priority: z.number().int().optional(),
      disputed: z.boolean().optional() })), openIssues: z.array(z.string()).optional() });
}

function publicAttempt(attempt: Assignment, full: boolean) {
  const { id, member, group, role, roleLabel, roleSource, phase, cwd, state, attemptId, version, generation } = attempt;
  return { id, member, group, role, roleLabel, roleSource, phase, cwd: full ? cwd : undefined, state, attemptId, version, generation };
}
function publicPromise(board: Board, group: LogicalGroup, promise: GroupPromise) {
  if (board.workspace?.phase === 'P1') return commitment(board, group, promise);
  const provider = board.tickets.find(t => t.groupId === group.groupId && t.status !== 'cancelled' &&
    (!t.integrator || t.integrator === t.id) && t.outputs?.some(o => o.name === promise.output));
  const contact = group.members.findLast(m => m.member === promise.contactDuty || m.dutyId === promise.contactDuty || m.ticketId === promise.contactDuty);
  const artifact = provider?.planArtifacts && Object.hasOwn(provider.planArtifacts, promise.output) ? provider.planArtifacts[promise.output] : undefined;
  const outstanding = promise.consumerGroupIds.filter(id => artifact?.state !== 'available' || !artifact.availableTo.includes(id));
  const successors = contact?.successors;
  const successor = provider ? successors?.find(duty => duty.ticketId === provider.id) : successors?.length === 1 ? successors[0] : undefined;
  return { ...promise, providerGroupId: group.groupId, providerTicketId: provider?.id,
    contact: successor?.member ?? contact?.member ?? promise.contactDuty, successors, outstanding,
    artifact: artifact?.state === 'available' ? { generation: artifact.generation, sourceHead: artifact.sourceHead } : undefined };
}
function publicGroup(group: LogicalGroup, board: Board, full: boolean) {
  const { groupId, name, purpose, covers, required, integrationOwner, criteria, milestones, promises, state, charterRev, planRev,
    source, syncedRev, head, mountGeneration, workRev, checkpointId, members, reason } = group;
  const tickets = board.tickets.filter(t => t.groupId === groupId);
  const view = group.view;
  const cwd = full && view && view.epoch === board.workspace?.runEpoch && view.generation === mountGeneration ? view.cwd : undefined;
  return { groupId, name, purpose, covers, required, integrationOwner, criteria, milestones, state, charterRev, planRev,
    source, syncedRev, head, mountGeneration, workRev, checkpointId, cwd, members, reason: full ? reason : undefined,
    ticketIds: tickets.map(t => t.id), active: tickets.flatMap(t => t.active ? [publicAttempt(t.active, full)] : []),
    promises: (promises ?? []).map(promise => publicPromise(board, group, promise)),
    incoming: (board.groups ?? []).flatMap(g => (g.promises ?? []).filter(p => p.consumerGroupIds.includes(groupId))
      .map(promise => publicPromise(board, g, promise))),
    decisions: full ? group.decisions : undefined, openIssues: full ? group.openIssues : undefined,
    exclusions: full ? group.exclusions : undefined };
}
function publicTicket(ticket: Ticket, full: boolean) {
  const { id, title, groupId, status, version, reason, role, roleSource, roleLabel, reviewer, access, phase, priority, required,
    covers, depends, edges, outputs, criteria, active, history, successorOf, planArtifacts, submissionCheck } = ticket;
  return { id, title, group: groupId, groupId, status, version, reason: full ? reason : undefined, role, roleSource, roleLabel, reviewer: reviewer || undefined,
    access, phase, priority, required, covers, depends, edges, outputs, criteria, successorOf, planArtifacts, submissionCheck,
    active: active && publicAttempt(active, full), history: history.map(entry => ({ ...publicAttempt(entry, full), reason: full ? entry.reason : undefined,
      report: full ? entry.report : undefined })),
    brief: full ? ticket.brief : undefined, resources: full ? ticket.resources : undefined, inputs: full ? ticket.inputs : undefined,
    generated: full ? ticket.generated : undefined, sharedResources: full ? ticket.sharedResources : undefined };
}
function actorGroup(board: Board, actor: PlanActor) {
  return actor.groupId ?? board.tickets.find(ticket => ticket.active?.sid === actor.actorSid ||
    ticket.history.some(entry => entry.sid === actor.actorSid))?.groupId;
}

function publicWaits(board: Board, roles: PlanRoles, ownGroup: string | undefined) {
  const waits = planWaits(board, roles);
  if (!ownGroup) return waits;
  // Expert-provided blocker summaries can contain paths, including inside another duty's wait chain.
  const redact = (items: PlanBlocker[]) => items.map(item => item.reasonGroup && item.reasonGroup !== ownGroup
    ? { ...item, reason: 'The responsible group reported a blocker.' } : item);
  return waits.map(wait => ({ ...wait, blockers: redact(wait.blockers), chain: redact(wait.chain) }));
}

function publicWorkspace(board: Board) {
  if (!board.workspace) return;
  const { goalId, mode, runEpoch, goalRev, baselineId, head, targetRef, coordinatorMember, phase } = board.workspace;
  return { goalId, mode, runEpoch, goalRev, baselineId, head, targetRef, coordinatorMember, phase, p2: board.workspace.p2 };
}

export function planToolBlocker(error: unknown) {
  if (error instanceof PlanError) return { ...response({ state: 'blocked', message: error.message, blockers: error.blockers,
    nextActions: [...new Set(error.blockers.map(item => item.nextAction))] }), isError: true };
  if (error instanceof ContributionError) return { ...response({ state: 'blocked', code: error.code, message: error.message,
    evidence: error.evidence }), isError: true };
  throw error;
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
  const p1Enabled = options.p1Enabled === true;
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
  const p0Group = z.object({ action: z.enum(planActions), ...groupFields });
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
  const p1Group = z.union([
    p0Group.strict(),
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
  const group = p1Enabled ? z.object({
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
  }).strict() : p0Group;
  const spec = z.object({ group: z.string().optional(), groupId, title: z.string(), brief: z.string(), role: z.string(), reviewer: z.string().optional(),
    taskSummary: z.string().regex(summary), reviewSummary: z.string().regex(summary).optional(), access: z.enum(['inspect', 'produce']),
    criteria: z.array(z.string()), resources: z.array(z.string()), depends: z.array(z.string()).optional(),
    roleSource: z.enum(['catalog', 'temporary']).optional(), roleLabel: z.string().optional(), covers: decisionList,
    inputs: z.array(z.object(link)).optional(), generated: decisionList, sharedResources: decisionList,
    edges: z.array(z.union([z.object({ ...link, kind: z.enum(['start', 'accept', 'observe']) }),
      z.object({ kind: z.literal('exclusive'), resource: z.string() })])).optional(),
    outputs: z.array(z.object({ name: z.string(), paths: z.array(z.string()), prerequisites: z.array(z.object(link)).optional(),
      criteria: decisionList, allowedGroups: decisionList })).optional(),
    integrator: z.string().optional(), priority: z.number().int().optional(), required: z.boolean().optional(),
    decisionRefs: decisionList, blockedByDecisions: decisionList, phase: z.enum(['work', 'review', 'verify']).optional(), successorOf: z.string().optional(),
    submissionCheck: z.string().optional(),
  });
  const ticketActions = ['create', 'revise', 'unblock', 'cancel'] as const;
  const ticketFields = { id: z.string().optional(), version: revision.optional(), spec: spec.optional(), reason: z.string().nullable().optional() };
  const ticket = p1Enabled ? z.object({ action: z.enum([...ticketActions, 'diagnose'] as const), ...ticketFields }).strict()
    : z.object({ action: z.enum(ticketActions), ...ticketFields });
  const boardFields = { id: z.string().optional(), groupId, attemptId: z.string().optional(), key: z.string().optional() };
  const p0Board = z.object({ action: z.enum(['view', 'receipt']).optional(), ...boardFields });
  const p1Board = z.object({ action: z.enum(['view', 'receipt', 'changes', 'diff', 'inputs', 'disputes']).optional(), ...boardFields,
    view: z.enum(['changes', 'diff', 'inputs', 'disputes']).optional(),
    cursor: z.number().int().nonnegative().optional(), limit: z.number().int().positive().max(50).optional(),
    detailPath: z.array(z.union([z.string(), z.number().int().nonnegative()])).optional(),
    detailOffset: z.number().int().nonnegative().optional(), detailVersion: z.string().regex(/^[0-9a-f]{64}$/).optional() }).strict();
  const board = p1Enabled ? p1Board : p0Board as typeof p1Board;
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
        state: 'accepted', ...(p1Enabled ? {} : { revision: state.workspace!.goalRev + 1 }),
        receipt: { attemptId: 'coordinator', key }, blockers: [], nextActions: [], ...change(state, db),
      }), p1Enabled ? (value, revision) => ({ ...value, revision }) : undefined));
    } catch (error) { return planToolBlocker(error); }
  }

  function expertMutation(store: WorkspaceStore, before: Board, actor: PlanActor, key: string, input: unknown,
    change: (board: Board, db: Database, attempt: SharedAssignment) => object) {
    const attempt = actor.attempt;
    if (!attempt || before.workspace?.phase !== 'P1') throw new Error('Only an admitted P1 expert may perform this action.');
    const intent = { kind: 'handoff' as const, goalId: before.workspace.goalId, runEpoch: attempt.runEpoch, actorSid: actor.actorSid,
      expectedRevision: before.workspace.goalRev, attemptId: attempt.attemptId, authRev: attempt.authRev,
      mountGeneration: attempt.generation, rootIdentity: attempt.rootIdentity, opKey: key };
    const receipt = store.applyHandoff(intent, { tool: 'group', input }, (board, db) => change(board, db, attempt));
    return response({ state: 'accepted', revision: receipt.publishedRevision, receipt: { attemptId: attempt.attemptId, key },
      blockers: [], nextActions: [], ...receipt.result as object });
  }

  pi.registerTool<typeof group>({
    name: 'group', label: 'Plan a logical workspace group', loadMode: 'essential', approval: 'write', parameters: group,
    description: p1Enabled
      ? 'Coordinator: create/revise/pause/resume/discard a logical group, submit its verified obligations, or request a pinned independent review. Also reassign an issue, transfer a promise, withdraw an output, or designate a sync resolver. Experts: propose or confirm scoped agreements, confirm only your own joint changes, consume pinned inputs, resolve a sync conflict, or acknowledge your personal inbox. None of these actions publishes work.'
      : 'Create a logical branch from the prepared baseline without starting a session or mount. Revise, pause, resume, or discard it by groupId and current planRev. An empty or investigation-only group is valid.',
    async execute(call, args, signal, _update, ctx) {
      const input = p1Enabled ? p1Group.parse(args) : p0Group.parse(args);
      if (input.action !== 'create' && input.action !== 'revise' && input.action !== 'pause' &&
          input.action !== 'resume' && input.action !== 'discard') {
        const store = options.store(ctx);
        const before = store.view();
        if (before.workspace?.phase !== 'P1') throw new Error('This group action requires P1.');
        try {
          switch (input.action) {
            case 'review': {
              const actor = coordinator(ctx, before);
              const review = requestGroupReview(store, actor, call, input);
              return response({ ...review, revision: store.receipt(actor, 'coordinator', call)!.publishedRevision,
                receipt: { attemptId: 'coordinator', key: call }, blockers: [], nextActions: [`Dispatch ${review.ticketId} in the pinned review root.`] });
            }
            case 'submit':
              return mutate(ctx, call, 'group', input, (state, db) => submitGroup(state, db, input));
            case 'transfer':
              return mutate(ctx, call, 'group', input, (state, db) => ({ transfer: transferCommitment(state, db, input) }));
            case 'withdraw':
              return mutate(ctx, call, 'group', input, (state, db) => ({ output: withdrawOutput(state, db, input) }));
            case 'reassign':
              return mutate(ctx, call, 'group', input, (state, db) => ({ issue: reassignAgreement(state, db, input) }));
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
              if (!actor.attempt) return mutate(ctx, call, 'group', input, (state, db) => ({ issue: confirmAgreement(state, db, undefined, input) }));
              return expertMutation(store, before, actor, call, input, (state, db, attempt) => ({ issue: confirmAgreement(state, db, attempt, input) }));
            case 'consume':
              if (!actor.attempt) return mutate(ctx, call, 'group', input, (state, db) => ({ input: consumeOutput(state, db, undefined, input) }));
              return expertMutation(store, before, actor, call, input, (state, db, attempt) => ({ input: consumeOutput(state, db, attempt, input) }));
            case 'propose':
              return expertMutation(store, before, actor, call, input, (state, db, attempt) => {
                const issue = proposeAgreement(state, db, attempt, input);
                return { issue: agreementProjection(state, attempt.group).issues.find(row => row.issueId === issue.issueId) };
              });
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
              if (!workspace) throw new Error('Resolve from the admitted mounted branch.');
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
          if (!name && !groupId) throw new PlanError('Provide a group name.');
          if (name && groupId && name !== groupId) throw new PlanError('At creation the group name is its branch ID.');
          result = createPlanGroup(state, name ?? groupId!, definition, from ?? undefined, at ?? undefined);
        } else {
          const id = groupId ?? name;
          if (!id) throw new PlanError('Provide a group ID.');
          if (action === 'revise') result = revisePlanGroup(state, id, planRev, definition, groupId ? name : undefined);
          else if (action === 'discard') result = discardPlanGroup(state, id, planRev, reason ?? '', db);
          else result = pausePlanGroup(state, id, planRev, action === 'pause');
        }
        return { group: publicGroup(result, state, true) };
      });
    },
  });
  pi.registerTool<typeof ticket>({
    name: 'ticket', label: 'Plan a workspace duty', loadMode: 'essential', approval: 'write', parameters: ticket,
    description: 'Create, revise, unblock, or cancel a duty. A duty has one group, a catalog role or temporary role task + roleLabel, inspect or produce access, criteria, and scoped write resources. A production spec can name a launcher-configured submissionCheck; never supply a command. Omission on revision retains the pinned check. Same-path collaboration is allowed; duplicate named outputs require one integrator. Changes require the current ticket version.'
      + (p1Enabled ? ' Use diagnose with the failed producer id and version, plus a full independent read-only diagnostic spec, to create and bind the duty before automatic dispatch.' : ''),
    async execute(call, input, signal, _update, ctx) {
      const store = options.store(ctx);
      const before = store.view();
      if (before.workspace?.phase === 'P1' && input.action === 'cancel') {
        const current = lease(ctx, store, before);
        try {
          if (!input.id || input.version === undefined || !input.reason?.trim()) throw new PlanError('Provide the ticket ID, current version, and cancellation reason.');
          return response(await cancelTicketWithDrafts(store, options.workspace?.(ctx), current,
            { opKey: call, ticketId: input.id, version: input.version, reason: input.reason }, signal));
        } catch (error) { return planToolBlocker(error); }
      }
      const roles = options.roles();
      return mutate(ctx, call, 'ticket', input, state => {
        const { action, id, version, spec, reason } = input;
        if (action !== 'create' && !id) throw new PlanError('Provide a ticket ID.');
        if (action === 'unblock') return { ticket: publicTicket(unblockPlanTicket(state, id!, version, reason ?? '', roles), true) };
        if (action === 'cancel') return { ticket: publicTicket(cancelPlanTicket(state, id!, version, reason ?? ''), true) };
        if (!spec) throw new PlanError('Provide the full ticket spec.');
        if (spec.group && spec.groupId && spec.group !== spec.groupId) throw new PlanError('Ticket group and groupId disagree.');
        const normalized = { ...spec, group: spec.groupId ?? spec.group, reviewer: spec.reviewer ?? '',
          reviewSummary: spec.reviewSummary ?? spec.taskSummary, depends: spec.depends ?? [] };
        if (action === 'diagnose') {
          if (state.workspace?.phase !== 'P1' || version === undefined || spec.access !== 'inspect' || spec.phase && spec.phase !== 'work') {
            throw new PlanError('Provide the current producer version and an independent read-only investigation spec for P1 diagnosis.');
          }
          const diagnostic = createPlanTicket(state, normalized, roles);
          const diagnosis = assignDiagnosis(state, { ticketId: id!, version, diagnosticTicketId: diagnostic.id });
          return { id: diagnostic.id, ticket: publicTicket(diagnostic, true), diagnosis };
        }
        const result = action === 'create' ? createPlanTicket(state, normalized, roles)
          : revisePlanTicket(state, id!, version, normalized, roles);
        return { id: result.id, ticket: publicTicket(result, true) };
      });
    },
  });
  pi.registerTool<typeof board>({
    name: 'board', label: 'Inspect workspace plan and progress', loadMode: 'essential', approval: 'read', parameters: board,
    description: p1Enabled
      ? 'Read current duties, coverage, group checks and scoped collaboration. Use view changes/diff/inputs/disputes with optional groupId, cursor and limit (maximum 50); paging does not mark notices read. Use action receipt with the original attemptId and key. For a compact result with continuation, keep the original selectors and pass detailPath (for example ["tickets",0,"history"]); use its next offset and version with that same path until complete.'
      : 'Read logical groups, scoped tickets, role availability, condition coverage, ranked ready IDs, and shortest blocking chains. Use action receipt with an original attemptId and operation key to recover an authorized receipt.',
    async execute(_call, { action, id, groupId, attemptId, key, view, cursor, limit, detailPath, detailOffset, detailVersion }, _signal, _update, ctx) {
      const detail = { detailPath, detailOffset, detailVersion };
      const store = options.store(ctx);
      const initial = store.view();
      if (action === 'receipt') {
        const actor = options.authorize(ctx, 'read', initial);
        const ws = initial.workspace;
        if (!ws || !attemptId || !key) throw new Error('A recorded goal, attemptId and operation key are required for a receipt.');
        const receipt = store.receipt({ goalId: ws.goalId, runEpoch: ws.runEpoch, actorSid: actor.actorSid }, attemptId, key);
        const result = receipt ? { receipt: { attemptId, key, state: receipt.state, kind: receipt.kind,
          result: ws.phase === 'P1' ? workspaceReceiptDetails(store, receipt) : receipt.result,
          publishedRevision: receipt.publishedRevision } } : { receipt: null };
        return ws.phase === 'P1' ? boardResponse(result, detail) : response(result);
      }
      const roles = options.roles();
      const project = (state: Board, db?: Database) => {
        const actor = options.authorize(ctx, 'read', state);
        const assignedGroup = actorGroup(state, actor);
        const canRead = (scope: string | undefined) => !assignedGroup || assignedGroup === scope;
        if (groupId) logicalGroup(state, groupId);
        if (state.workspace?.phase === 'P1') {
          const actionView = action !== 'view' ? action : undefined;
          if (view && actionView && view !== actionView) throw new Error('Board action and view disagree.');
          if (assignedGroup && !actor.attempt) throw new Error('An admitted attempt is required to view a branch.');
          const page = { attempt: actor.attempt, groupId, view: view ?? actionView, cursor, limit };
          if (page.view || cursor !== undefined || limit !== undefined) return boardResponse(collaborationPage(state, db, page), detail);
          const scope = groupId ?? assignedGroup;
          const matching = state.tickets.filter(ticket => (!id || ticket.id === id) && (!scope || ticket.groupId === scope));
          const selected = id || groupId ? matching : matching.filter(ticket => ticket.status !== 'done' && ticket.status !== 'cancelled');
          const waits = publicWaits(state, roles, assignedGroup);
          return boardResponse({ goal: state.goal, paused: state.paused, closed: state.closed, workspace: publicWorkspace(state), roles,
            goalPlan: assignedGroup ? undefined : state.goalPlan, decisions: assignedGroup ? undefined : state.control?.decisions,
            groups: (state.groups ?? []).filter(group => !scope || group.groupId === scope).map(group => canRead(group.groupId)
              ? publicGroup(group, state, true) : { groupId: group.groupId, name: group.name, state: group.state }),
            tickets: selected.map(ticket => canRead(ticket.groupId) ? publicTicket(ticket, true)
              : { id: ticket.id, groupId: ticket.groupId, status: ticket.status, member: ticket.active?.member }),
            ready: readyPlan(state, roles).filter(ticket => !scope || ticket.groupId === scope).map(ticket => ticket.id),
            coverage: planCoverage(state), blockers: waits.filter(wait => selected.some(ticket => ticket.id === wait.id)),
            collaboration: groupId && !canRead(groupId) ? undefined : collaborationPage(state, db, page),
            groupProgress: scopedGroups(state, assignedGroup, groupId), controlMode: state.control?.mode,
            feedback: assignedGroup ? undefined : feedbackStatus(state).filter(row => !row.replied),
            freeze: assignedGroup ? undefined : freezeStatus(state), delivery: assignedGroup ? undefined : deliveryStatus(state),
            recovery: assignedGroup ? undefined : state.publicationPending }, detail);
        }
        const summary = { goal: state.goal, paused: state.paused, closed: state.closed, workspace: publicWorkspace(state), roles,
          goalPlan: assignedGroup ? undefined : state.goalPlan, decisions: assignedGroup ? undefined : state.decisions,
          groups: (state.groups ?? []).filter(g => !groupId || g.groupId === groupId).map(g => publicGroup(g, state, canRead(g.groupId))),
          tickets: state.tickets.filter(t => (!id || t.id === id) && (!groupId || t.groupId === groupId)).map(t => publicTicket(t, canRead(t.groupId))),
          coverage: planCoverage(state), ready: readyPlan(state, roles).map(t => t.id), blockers: publicWaits(state, roles, assignedGroup) };
        return p1Enabled ? boardResponse(summary, detail) : response(summary);
      };
      return initial.workspace?.phase === 'P1' ? store.read(project) : project(initial);
    },
  });
  pi.registerTool<typeof todo>({
    name: 'team_todo', label: 'Inspect projected team duties', loadMode: 'essential', approval: 'read', parameters: todo,
    description: 'View group milestones, open duties, and promises; defaults to your own group. Filter by groupId, member, or ticket ID. This tool does not change individual TODOs or mark events read.',
    async execute(_call, input, _signal, _update, ctx) {
      const state = options.store(ctx).view();
      const actor = options.authorize(ctx, 'read', state);
      const ownGroup = actorGroup(state, actor);
      const p1 = state.workspace?.phase === 'P1';
      const groupId = input.groupId ?? input.group ?? (input.member ? undefined : ownGroup);
      const id = input.id ?? input.ticket;
      const roles = options.roles();
      const waits = publicWaits(state, roles, ownGroup);
      const scoped = (state.groups ?? []).filter(g => (!groupId || g.groupId === groupId) &&
        (!input.member || g.members.some(member => member.member === input.member)));
      const tickets = state.tickets.filter(t => scoped.some(g => g.groupId === t.groupId) && (!id || t.id === id) &&
        (!input.member || t.active?.member === input.member || t.history.some(h => h.member === input.member)));
      return response({ coordinator: ownGroup ? undefined : { ready: readyPlan(state, roles).map(t => t.id), coverage: planCoverage(state) },
        groups: scoped.map(g => p1 && ownGroup && ownGroup !== g.groupId
          ? { groupId: g.groupId, name: g.name, state: g.state } : publicGroup(g, state, !ownGroup || ownGroup === g.groupId)),
        duties: tickets.map(t => p1 && ownGroup && ownGroup !== t.groupId
          ? { id: t.id, groupId: t.groupId, status: t.status, member: t.active?.member }
          : { ...publicTicket(t, !ownGroup || ownGroup === t.groupId), wait: waits.find(w => w.id === t.id) }) });
    },
  });
}
