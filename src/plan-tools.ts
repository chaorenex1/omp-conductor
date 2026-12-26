import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import type { Assignment, Board, Ticket } from './model.ts';
import type { GroupPromise, LogicalGroup, PlanBlocker } from './plan.ts';
import type { WorkspaceStore } from './workspace-store.ts';
import { response } from './dispatch.ts';
import {
  cancelPlanTicket, createPlanGroup, createPlanTicket, discardPlanGroup, logicalGroup, pausePlanGroup, PlanError,
  planCoverage, planWaits, readyPlan, revisePlanGroup, revisePlanTicket, unblockPlanTicket,
} from './plan.ts';

type Zod = ExtensionAPI['zod'];
type PlanRoles = Readonly<Record<string, unknown>> | undefined;
interface PlanActor { actorSid: string; member?: string; groupId?: string }
interface PlanTools {
  store(ctx: ExtensionContext): WorkspaceStore;
  authorize(ctx: ExtensionContext, access: 'read' | 'write', board: Board): PlanActor;
  roles(): PlanRoles;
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
function publicPromise(group: LogicalGroup, promise: GroupPromise, tickets: Ticket[]) {
  const provider = tickets.find(t => t.groupId === group.groupId && t.status !== 'cancelled' &&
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
    promises: (promises ?? []).map(promise => publicPromise(group, promise, tickets)),
    incoming: (board.groups ?? []).flatMap(g => (g.promises ?? []).filter(p => p.consumerGroupIds.includes(groupId))
      .map(promise => publicPromise(g, promise, board.tickets))),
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
  const { goalId, mode, runEpoch, goalRev, baselineId, head, targetRef, coordinatorMember } = board.workspace;
  return { goalId, mode, runEpoch, goalRev, baselineId, head, targetRef, coordinatorMember };
}

export function registerPlanTools(pi: ExtensionAPI, options: PlanTools) {
  const { zod: z } = pi;
  const decisionList = z.array(z.string()).optional();
  const groupId = z.string().optional();
  const group = z.object({
    action: z.enum(['create', 'revise', 'pause', 'resume', 'discard']), name: z.string().optional(), groupId,
    planRev: z.number().int().positive().optional(), from: z.string().nullable().optional(), at: z.string().nullable().optional(),
    reason: z.string().nullable().optional(), purpose: z.string().optional(), exclusions: decisionList,
    covers: decisionList, required: z.boolean().optional(), integrationOwner: z.string().optional(),
    criteria: decisionList, milestones: decisionList, decisions: decisionList, openIssues: decisionList,
    promises: z.array(z.object({ promiseId: z.string(), output: z.string(), consumerGroupIds: z.array(z.string()),
      contactDuty: z.string(), neededAt: z.string(), acceptance: z.string() })).optional(),
  });
  const link = { ticketId: z.string(), output: z.string().optional(), generation: z.number().int().positive().optional() };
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
  const ticket = z.object({ action: z.enum(['create', 'revise', 'unblock', 'cancel']), id: z.string().optional(),
    version: z.number().int().positive().optional(), spec: spec.optional(), reason: z.string().nullable().optional() });
  const board = z.object({ action: z.enum(['view', 'receipt']).optional(), id: z.string().optional(), groupId,
    attemptId: z.string().optional(), key: z.string().optional() });
  const todo = z.object({ action: z.literal('view').optional(), op: z.literal('view').optional(), groupId, group: z.string().optional(),
    member: z.string().optional(), id: z.string().optional(), ticket: z.string().optional() });

  function mutate(ctx: ExtensionContext, key: string, tool: string, input: unknown, change: (board: Board) => object) {
    const store = options.store(ctx);
    const before = store.view();
    const actor = options.authorize(ctx, 'write', before);
    const workspace = before.workspace;
    if (!workspace || !actor.actorSid || actor.actorSid !== workspace.coordinator?.session) throw new Error('Only the current coordinator may change the plan.');
    const identity = { goalId: workspace.goalId, runEpoch: workspace.runEpoch, actorSid: actor.actorSid };
    try {
      return response(store.applyPlan(identity, key, { tool, input }, state => ({
        state: 'accepted', revision: state.workspace!.goalRev + 1, receipt: { attemptId: 'coordinator', key },
        ...change(state), blockers: [], nextActions: [],
      })));
    } catch (error) {
      if (!(error instanceof PlanError)) throw error;
      // The failed transaction made no change; return actionable causes rather than a partial plan.
      return { ...response({ state: 'blocked', message: error.message, blockers: error.blockers,
        nextActions: [...new Set(error.blockers.map(item => item.nextAction))] }), isError: true };
    }
  }

  pi.registerTool<typeof group>({
    name: 'group', label: 'Plan a logical workspace group', loadMode: 'essential', approval: 'write', parameters: group,
    description: 'Create a logical branch from the prepared baseline without starting a session or mount. Revise, pause, resume, or discard it by groupId and current planRev. An empty or investigation-only group is valid.',
    async execute(call, input, _signal, _update, ctx) {
      return mutate(ctx, call, 'group', input, state => {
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
          else if (action === 'discard') result = discardPlanGroup(state, id, planRev, reason ?? '');
          else result = pausePlanGroup(state, id, planRev, action === 'pause');
        }
        return { group: publicGroup(result, state, true) };
      });
    },
  });
  pi.registerTool<typeof ticket>({
    name: 'ticket', label: 'Plan a workspace duty', loadMode: 'essential', approval: 'write', parameters: ticket,
    description: 'Create, revise, unblock, or cancel a duty. A duty has one group, a catalog role or temporary role task + roleLabel, inspect or produce access, criteria, and scoped write resources. A production spec can name a launcher-configured submissionCheck; never supply a command. Omission on revision retains the pinned check. Same-path collaboration is allowed; duplicate named outputs require one integrator. Changes require the current ticket version.',
    async execute(call, input, _signal, _update, ctx) {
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
        const result = action === 'create' ? createPlanTicket(state, normalized, roles)
          : revisePlanTicket(state, id!, version, normalized, roles);
        return { id: result.id, ticket: publicTicket(result, true) };
      });
    },
  });
  pi.registerTool<typeof board>({
    name: 'board', label: 'Inspect workspace plan and progress', loadMode: 'essential', approval: 'read', parameters: board,
    description: 'Read logical groups, scoped tickets, role availability, condition coverage, ranked ready IDs, and shortest blocking chains. Use action receipt with an original attemptId and operation key to recover an authorized receipt.',
    async execute(_call, { action, id, groupId, attemptId, key }, _signal, _update, ctx) {
      const store = options.store(ctx);
      const state = store.view();
      const actor = options.authorize(ctx, 'read', state);
      if (action === 'receipt') {
        const ws = state.workspace;
        if (!ws || !attemptId || !key) throw new Error('A recorded goal, attemptId and operation key are required for a receipt.');
        const receipt = store.receipt({ goalId: ws.goalId, runEpoch: ws.runEpoch, actorSid: actor.actorSid }, attemptId, key);
        return response(receipt ? { receipt: { attemptId, key, state: receipt.state, kind: receipt.kind, result: receipt.result,
          publishedRevision: receipt.publishedRevision } } : { receipt: null });
      }
      const roles = options.roles();
      const assignedGroup = actorGroup(state, actor);
      const canRead = (scope: string | undefined) => !assignedGroup || assignedGroup === scope;
      if (groupId) logicalGroup(state, groupId);
      return response({ goal: state.goal, paused: state.paused, closed: state.closed, workspace: publicWorkspace(state), roles,
        goalPlan: assignedGroup ? undefined : state.goalPlan, decisions: assignedGroup ? undefined : state.decisions,
        groups: (state.groups ?? []).filter(g => !groupId || g.groupId === groupId).map(g => publicGroup(g, state, canRead(g.groupId))),
        tickets: state.tickets.filter(t => (!id || t.id === id) && (!groupId || t.groupId === groupId)).map(t => publicTicket(t, canRead(t.groupId))),
        coverage: planCoverage(state), ready: readyPlan(state, roles).map(t => t.id), blockers: publicWaits(state, roles, assignedGroup) });
    },
  });
  pi.registerTool<typeof todo>({
    name: 'team_todo', label: 'Inspect projected team duties', loadMode: 'essential', approval: 'read', parameters: todo,
    description: 'View group milestones, open duties, and promises; defaults to your own group. Filter by groupId, member, or ticket ID. This tool does not change individual TODOs or mark events read.',
    async execute(_call, input, _signal, _update, ctx) {
      const state = options.store(ctx).view();
      const actor = options.authorize(ctx, 'read', state);
      const ownGroup = actorGroup(state, actor);
      const groupId = input.groupId ?? input.group ?? (input.member ? undefined : ownGroup);
      const id = input.id ?? input.ticket;
      const roles = options.roles();
      const waits = publicWaits(state, roles, ownGroup);
      const scoped = (state.groups ?? []).filter(g => (!groupId || g.groupId === groupId) &&
        (!input.member || g.members.some(member => member.member === input.member)));
      const tickets = state.tickets.filter(t => scoped.some(g => g.groupId === t.groupId) && (!id || t.id === id) &&
        (!input.member || t.active?.member === input.member || t.history.some(h => h.member === input.member)));
      return response({ coordinator: ownGroup ? undefined : { ready: readyPlan(state, roles).map(t => t.id), coverage: planCoverage(state) },
        groups: scoped.map(g => publicGroup(g, state, !ownGroup || ownGroup === g.groupId)),
        duties: tickets.map(t => ({ ...publicTicket(t, !ownGroup || ownGroup === t.groupId), wait: waits.find(w => w.id === t.id) })) });
    },
  });
}
