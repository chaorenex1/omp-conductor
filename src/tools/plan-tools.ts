import { randomUUID } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from '@oh-my-pi/pi-coding-agent';
import { collaborationPage } from '../collaboration/collaboration.ts';
import { publicRequiredChecks } from '../collaboration/submission-check.ts';
import { historicalCommitments } from '../delivery/delivery-archive.ts';
import { preparationOwnerState, projectPreparations } from '../host/preparations.ts';
import { attemptSuperseded, feedbackStatus } from '../planning/control.ts';
import type { Assignment, Board, RecordEntry, TicketRecord, TicketRecordStatus } from '../planning/model.ts';
import { NamingError, roleName } from '../planning/names.ts';
import { createPlanGroup, discardPlanGroup, effectiveGoal, executionMemberName, executions, executionStatus, logicalGroup, pausePlanGroup, PlanError, requireActiveAttempt,
  revisePlanGroup, teamMemberName, type LogicalGroup, type SharedAssignment,
} from '../planning/plan.ts';
import { publicPlans, publicTodo, TodoRevisionError, todoOwner, viewTodos } from '../planning/team-todo.ts';
import type { SealedBatch } from '../publication/publication-state.ts';
import { readTeamDelivery } from '../publication/team-delivery.ts';
import { prompt } from '../resources/prompts.ts';
import { epochRecoveryStatus, publicRecoveryStatus } from '../storage/epoch-recovery.ts';
import { readExecutionReportText } from '../storage/execution-reports.ts';
import { teamByName, teamNameOf, type WorkspaceState, type WorkspaceStore } from '../storage/workspace-store.ts';
import { latestGitReport, publicOmpTasks, type NativeTaskRow, type ReportedGit } from '../supervision/reports.ts';
import { toolDisplay } from '../ui/tool-renderer.ts';
import { recordedBranchDraft, type BranchConflictInput } from '../workspace/branch-engine.ts';
import { ContributionError } from '../workspace/checkpoints.ts';
import { boardReportDetail, boardReportResponse, boardResponse } from './board-response.ts';
import type { DirectoryTeam } from './directory.ts';
import { diagnosticReportState, localDiagnostics, mainStartup } from './recovery.ts';
import { workspaceReceiptDetails } from './receipt.ts';
import { response } from './response.ts';

interface PlanActor { actorSid: string; attempt?: SharedAssignment }
interface PlanTools {
  store(ctx: ExtensionContext, teamId?: string): WorkspaceStore;
  recoveryStore?(ctx: ExtensionContext, teamId?: string): WorkspaceStore;
  teams?(ctx: ExtensionContext): Board[];
  directory?(ctx: ExtensionContext, teamName?: string): DirectoryTeam[];
  mainStarting?(teamId?: string): boolean;
  reportIssueAvailable?(ctx: ExtensionContext, board?: Board): boolean;
  authorize(ctx: ExtensionContext, access: 'read' | 'write', board: Board): PlanActor;
  authorizeTodo(ctx: ExtensionContext, board: Board): PlanActor;
  nativeTasks?(ctx: ExtensionContext, board: Board): readonly NativeTaskRow[] | undefined;
  discoverRoles?(): Promise<readonly { name: string; source: string }[]>;
}

function publicTicket(ticket: TicketRecord) {
  const { id, name, title, brief, groupId, assignee, progress, depends, executionIds, attemptIds, handoffIds,
    recordStatus = 'pending', recordRev = 0, recordBy, reason, migrationWarning } = ticket;
  return { id, name, title, brief, groupId, assignee, progress, depends, executionIds, attemptIds, handoffIds,
    recordStatus, recordRev, recordBy, reason: recordStatus === 'cancelled' ? reason : undefined, migrationWarning };
}

function publicAttempt(board: Board, execution: { id: string; name: string }, attempt: Assignment, branchAccess: boolean) {
  const { id, member, role, group, cwd, state, attemptId, version, generation, nativeJob, roleSource, goalRevision,
    conditionRevisions, revokedByGoalRevision, inputVersions } = attempt;
  return { executionId: id, member: teamMemberName(member), address: `agent://${member}`, role, roleSource, groupId: group,
    cwd: branchAccess ? cwd : undefined, state, attemptId, version, generation, nativeJob, goalRevision,
    conditionRevisions, revokedByGoalRevision, inputVersions, stale: attemptSuperseded(board, execution, attempt) || undefined };
}

function visibleReport(entry: RecordEntry | undefined, groupAccess: boolean) {
  const report = entry?.report;
  return groupAccess || report?.outcome === 'submit' ? report : undefined;
}

function batchReport(batch: SealedBatch, entry: RecordEntry | undefined) {
  // A shared batch is not permission to read the original operation receipt.
  if (batch.outcome === 'submit' && !batch.issuerSuperseded && entry?.batchId === batch.batchId &&
    entry.id === batch.ticketId && entry.group === batch.sourceGroup && entry.attemptId === batch.producerAttemptId &&
    entry.version === batch.ticketVersion && entry.report?.outcome === 'submit') return entry.report;
}

function publicGroup(group: LogicalGroup, board: Board, branchAccess: boolean) {
  const { groupId, name, kind, purpose, memberNames, state, planRev, reason, syncedRev, head, mountGeneration, workRev, checkpointId, view,
    fork, pushedHead } = group;
  const cwd = view && view.epoch === board.workspace?.runEpoch && view.generation === mountGeneration ? view.cwd : undefined;
  return { groupId, name, kind, purpose, memberNames, state, planRev, reason, ...(branchAccess && {
    syncedRev: kind ? undefined : syncedRev, head, mountGeneration, workRev, checkpointId, cwd, fork, pushedHead,
    pendingMerge: kind === 'branch' && head !== (pushedHead ?? fork),
  }) };
}

function publicWorkspace(board: Board) {
  if (!board.workspace) return;
  const { goalId, runEpoch, goalRev, baselineId, head, realRev, targetRef, coordinatorMember, coordinatorLaunch } = board.workspace;
  return { goalId, teamId: goalId, teamName: teamNameOf(board), runEpoch, goalRev, baselineId, head, realRev, targetRef, coordinatorMember,
    coordinatorLaunch: coordinatorLaunch && { phase: coordinatorLaunch.phase, failure: coordinatorLaunch.failure } };
}

function reportedGit(board: Board) {
  const report = latestGitReport(board);
  if (report) return { ...report.git, source: 'coordinator_report' as const, reportId: report.id, at: report.at,
    coordinator: report.coordinator, goalRevision: report.goalRevision };
}

export type ConflictScope = { teamId: string; groupId: string; scope: 'main' | 'draft'; kind: string; path: string; paths: string[] };
export function branchConflictScopes(db: Database, teamIds: readonly string[], groupId?: string): ConflictScope[] {
  if (!teamIds.length || !db.query("SELECT 1 FROM sqlite_schema WHERE name='workspace_proof_state'").get()) return [];
  return db.query<Omit<ConflictScope, 'paths'> & { paths: string }, [string, string | null, string | null]>(`SELECT p.goal_id AS teamId,
    p.group_id AS groupId, c.value ->> 'scope' AS scope, c.value ->> 'kind' AS kind, c.value ->> 'path' AS path, c.value -> 'paths' AS paths
    FROM workspace_proof_state p JOIN json_each(p.payload,'$.branchConflict.conflicts') c
    WHERE p.goal_id IN (SELECT value FROM json_each(?)) AND (? IS NULL OR p.group_id=?) ORDER BY p.goal_id,p.group_id,c.key`)
    .all(JSON.stringify(teamIds), groupId ?? null, groupId ?? null)
    .map(({ paths, ...scope }) => ({ ...scope, paths: JSON.parse(paths) as string[] }));
}

function branchPage(board: Board, db: Database, view: 'changes' | 'inputs' | 'conflicts' | undefined, groupId: string | undefined,
  cursor = 0, limit = 12, key?: string) {
  const { goalId: teamId, baselineId, head } = board.workspace!;
  if (view === 'inputs') return { teamId, baselineId, mainRev: head, group: groupId && publicGroup(logicalGroup(board, groupId), board, true) };
  if (view === 'conflicts' && key === undefined) {
    const haveLedger = db.query("SELECT 1 FROM sqlite_schema WHERE name='workspace_proof_state'").get();
    const rows = haveLedger ? db.query<{ groupId: string; conflict: string }, [string, string | null, string | null, number, number]>(`
      SELECT group_id AS groupId, json_extract(payload,'$.branchConflict') AS conflict FROM workspace_proof_state
      WHERE goal_id=? AND (? IS NULL OR group_id=?) AND json_type(payload,'$.branchConflict')='object'
      ORDER BY group_id LIMIT ? OFFSET ?`).all(teamId, groupId ?? null, groupId ?? null, limit + 1, cursor) : [];
    return { teamId, conflicts: rows.slice(0, limit).map(({ groupId, conflict }) =>
      ({ groupId, ...JSON.parse(conflict) as BranchConflictInput })), nextCursor: rows.length > limit ? cursor + limit : null };
  }
  const haveOperations = db.query("SELECT 1 FROM sqlite_schema WHERE name='workspace_branch_operations'").get();
  if (key !== undefined) {
    if (!groupId) throw new PlanError('Select the original branch groupId alongside the operation key.');
    const operation = haveOperations ? db.query<{ result: string }, [string, string, string]>(`
      SELECT result FROM workspace_branch_operations WHERE goal_id=? AND group_id=? AND op_key=? AND kind='push'`).get(teamId, groupId, key) : undefined;
    return { teamId, groupId, key, operation: operation ? JSON.parse(operation.result) as unknown : null };
  }
  const operations = haveOperations ? db.query<{
    groupId: string; kind: string; key: string; state: string; head: string; commitId: string | null; paths: string;
  }, [string, string | null, string | null, number, number]>(`
    SELECT group_id AS groupId, kind, op_key AS key, result ->> 'state' AS state, result ->> 'head' AS head,
      result ->> 'commitId' AS commitId, result -> 'paths' AS paths
    FROM workspace_branch_operations WHERE goal_id=? AND (? IS NULL OR group_id=?)
    ORDER BY group_id,kind,op_key LIMIT ? OFFSET ?`).all(teamId, groupId ?? null, groupId ?? null, limit + 1, cursor) : [];
  const recordedDraft = groupId && cursor === 0 ? recordedBranchDraft(board, db, groupId) : undefined;
  return { teamId, operations: operations.slice(0, limit).map(({ paths, ...row }) => ({ ...row, paths: JSON.parse(paths) as string[] })),
    ...(groupId && cursor === 0 && { draft: { recorded: recordedDraft ?? null, currentMountSampled: false } }),
    nextCursor: operations.length > limit ? cursor + limit : null };
}

export interface TeamOverview {
  teamId: string;
  teamName?: string;
  goal: string;
  runEpoch: number;
  updatedAt?: number;
  closed: boolean;
  owned: boolean;
  controlMode: NonNullable<Board['control']>['mode'];
  coordinator?: string;
  coordinatorLaunch?: Pick<NonNullable<WorkspaceState['coordinatorLaunch']>, 'phase' | 'failure'>;
  progress?: { reportId: number; at: number; summary: string; next: string };
  executions: { executionId: string; name: string; groupId: string; status: string }[];
  totalExecutions: number;
  branchConflicts: ConflictScope[];
  mainRev?: string;
  delivery?: Board['teamDelivery'];
  reportedGit?: ReportedGit & { source: 'coordinator_report'; reportId: number; at: number; coordinator: string; goalRevision?: number };
  recovery: boolean;
}

export function teamOverview(board: Board, actorSid: string, conflicts: readonly ConflictScope[]): TeamOverview {
  const ws = board.workspace!;
  const ownsTeam = board.hostMainSid === actorSid;
  const launch = ws.coordinatorLaunch;
  const report = board.supervision?.current;
  const currentGroups = new Set(board.groups?.filter(group => group.state !== 'discarded').map(group => group.groupId));
  const activeConflicts = conflicts.filter(conflict => currentGroups.has(conflict.groupId));
  const executionRows = executions(board).filter(execution => {
    const epoch = (execution.active ?? execution.history.at(-1))?.runEpoch;
    return epoch === undefined || epoch === ws.runEpoch;
  });
  const recentExecutions = executionRows.slice(-12).map(execution => ({ executionId: execution.id, name: executionMemberName(execution),
    groupId: execution.groupId, status: executionStatus(execution, board) }));
  return {
    teamId: ws.goalId, teamName: teamNameOf(board), goal: board.goalPlan?.text ?? board.goal,
    runEpoch: ws.runEpoch, updatedAt: ws.updatedAt, closed: board.closed, owned: ownsTeam,
    controlMode: board.control?.mode ?? (board.paused ? 'paused' : 'running'), coordinator: ws.coordinatorMember ?? launch?.member,
    coordinatorLaunch: launch && { phase: launch.phase, failure: launch.failure },
    progress: report && { reportId: report.id, at: report.at, summary: report.summary, next: report.next },
    executions: recentExecutions, totalExecutions: executionRows.length, branchConflicts: activeConflicts,
    mainRev: ws.head, delivery: board.teamDelivery, reportedGit: reportedGit(board),
    recovery: !!(ws.recovery || board.publicationPending || board.teamDeliveryPending),
  };
}

function recordReferences(board: Board, id: string) {
  const ticket = board.tickets.find(ticket => ticket.id === id);
  const executionIds = new Set(ticket?.executionIds);
  const attemptIds = new Set(ticket?.attemptIds);
  const handoffIds = new Set(ticket?.handoffIds);
  if (handoffIds.size) {
    for (const batch of board.sealedBatches ?? []) {
      if (handoffIds.has(batch.batchId)) attemptIds.add(batch.producerAttemptId);
    }
  }
  return { executionIds, attemptIds, handoffIds };
}

export function planToolBlocker(error: unknown) {
  if (error instanceof PlanError) return { ...response({ state: 'blocked', message: error.message, blockers: error.blockers,
    nextActions: [...new Set(error.blockers.map(item => item.nextAction))] }), isError: true };
  if (error instanceof ContributionError) return { ...response({ state: 'blocked', code: error.code, message: error.message,
    evidence: error.evidence }), isError: true };
  throw error;
}

export function registerPlanTools(pi: ExtensionAPI, options: PlanTools, role: 'main' | 'coordinator' | 'expert' = 'coordinator',
  messaging = false) {
  const { zod: z } = pi;
  const items = z.array(z.string());
  const text = z.string().trim().min(1);
  const references = z.array(text);
  const revision = z.number().int().positive();
  const cursor = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
  const groupId = text.optional();
  const groupActions = ['create', 'revise', 'pause', 'resume', 'discard'] as const;
  const groupFields = { purpose: text.optional(), memberNames: references.optional() };
  const group = z.object({ action: z.enum(groupActions), groupId, name: text.optional(), planRev: revision.optional(),
    reason: text.optional(), ...groupFields }).strict();
  const groupAction = z.union([
    z.object({ action: z.literal('create'), groupId, name: text.optional(), ...groupFields }).strict(),
    z.object({ action: z.literal('revise'), groupId: text, planRev: revision, name: text.optional(), ...groupFields }).strict(),
    z.object({ action: z.enum(['pause', 'resume']), groupId: text, planRev: revision }).strict(),
    z.object({ action: z.literal('discard'), groupId: text, planRev: revision, reason: text }).strict(),
  ]);
  const recordFields = { name: text, title: text, brief: text, groupId: text.nullable().optional(), assignee: text.nullable().optional(),
    progress: text.nullable().optional(), depends: references.optional(), executionIds: references.optional(),
    attemptIds: references.optional(), handoffIds: references.optional() };
  const spec = z.object(recordFields).strict();
  const patch = spec.partial();
  const recordStatus = z.enum(['pending', 'in_progress', 'blocked', 'completed', 'cancelled']);
  const recordIdentity = { id: text, expectedRecordRev: cursor };
  const ticket = z.object({ action: z.enum(['create', 'revise', 'status', 'cancel']), id: text.optional(),
    expectedRecordRev: cursor.optional(), spec: patch.optional(), status: recordStatus.optional(), reason: text.optional() }).strict();
  const ticketAction = z.union([
    z.object({ action: z.literal('create'), spec, status: recordStatus.optional() }).strict(),
    z.object({ action: z.literal('revise'), ...recordIdentity, spec: patch }).strict(),
    z.object({ action: z.literal('status'), ...recordIdentity, status: recordStatus }).strict(),
    z.object({ action: z.literal('cancel'), ...recordIdentity, reason: text.optional() }).strict(),
  ]);
  const team = { teamName: text.optional() };
  const selectors = { id: text.optional(), groupId, executionId: text.optional() };
  const planSelectors = { ...selectors, member: text.optional(), all: z.boolean().optional() };
  // Keep continuation fields off the startup board schema.
  const board = z.object({ action: z.enum(['view', 'directory']).optional(), ...team, ...selectors }).strict();
  const detailFields = { detailPath: z.array(z.union([z.string(), cursor])).optional(), detailOffset: cursor.optional(),
    detailVersion: z.string().regex(/^[0-9a-f]{64}$/).optional() };
  const pageFields = { cursor: cursor.optional(), limit: revision.max(50).optional() };
  const teamView = z.enum(['changes', 'inputs', 'conflicts']);
  const boardActions = ['view', 'directory', 'receipt', 'changes', 'inputs', 'conflicts', 'plan', 'plans', 'history', 'report', 'diagnostics'] as const;
  const queryActions = role === 'main' ? [...boardActions, 'delivery', 'recovery'] as const
    : role === 'coordinator' ? [...boardActions, 'delivery', 'roles'] as const : boardActions;
  const query = z.object({ action: z.enum(queryActions).optional(),
    ...team, ...planSelectors, attemptId: text.optional(), batchId: text.optional(), key: text.optional(),
    view: teamView.optional(), ...pageFields, ...detailFields }).strict();
  const scopedDetail = { ...team, ...detailFields };
  const reportFields = { action: z.literal('report'), ...scopedDetail, detailPath: z.array(z.literal('report')).min(1).max(1).optional() };
  const boardAction = z.union([
    z.object({ action: z.literal('directory'), ...scopedDetail }).strict(),
    z.object({ action: z.literal('view').optional(), ...selectors, view: teamView.optional(), ...pageFields, ...scopedDetail }).strict(),
    z.object({ action: z.enum(['changes', 'inputs']), groupId, ...pageFields, ...scopedDetail }).strict(),
    z.object({ action: z.literal('conflicts'), groupId, key: text.optional(), ...pageFields, ...scopedDetail }).strict(),
    z.object({ action: z.literal('delivery'), key: text.optional(), ...scopedDetail }).strict(),
    z.object({ action: z.literal('receipt'), attemptId: text, key: text, ...scopedDetail }).strict(),
    z.object({ action: z.literal('history'), ...pageFields, ...scopedDetail }).strict(),
    z.object({ ...reportFields, executionId: text, attemptId: text }).strict(),
    z.object({ ...reportFields, batchId: text }).strict(),
    z.object({ action: z.literal('recovery'), groupId, ...scopedDetail }).strict(),
    z.object({ action: z.literal('diagnostics'), groupId, ...scopedDetail }).strict(),
    z.object({ action: z.literal('roles'), ...scopedDetail }).strict(),
    z.object({ action: z.literal('plan'), ...scopedDetail }).strict(),
    z.object({ action: z.literal('plans'), ...planSelectors, ...scopedDetail }).strict(),
  ]);
  const list = z.array(z.object({ phase: z.string(), items }).strict());
  const itemAction = z.enum(['start', 'done', 'rm', 'abandon']);
  const todo = z.object({ op: z.enum(['init', 'append', 'start', 'done', 'rm', 'abandon', 'view']).optional(),
    list: list.optional(), phase: z.string().optional(), items: items.optional(), revision: revision.optional(),
    itemId: text.optional(), ...planSelectors }).strict();
  const todoAction = z.union([
    z.object({ op: z.literal('view').optional(), ...planSelectors }).strict(),
    z.object({ op: z.literal('init'), list }).strict(),
    z.object({ op: z.literal('append'), revision, phase: z.string(), items }).strict(),
    z.object({ op: itemAction, revision, itemId: text }).strict(),
  ]);
  type PlanSelectors = { id?: string; groupId?: string; executionId?: string; member?: string; all?: boolean };

  function coordinator(ctx: ExtensionContext, before: Board) {
    const actor = options.authorize(ctx, 'write', before);
    const workspace = before.workspace;
    if (!workspace || actor.attempt || !actor.actorSid || actor.actorSid !== workspace.coordinator?.session) {
      throw new Error('Only the current coordinator may manage groups and ticket records.');
    }
    return { goalId: workspace.goalId, runEpoch: workspace.runEpoch, actorSid: actor.actorSid };
  }

  if (role === 'coordinator') pi.registerTool<typeof group>({
    name: 'group', label: prompt('tools/group-label'), loadMode: 'essential', approval: 'write', strict: false, parameters: group,
    description: prompt('tools/group'), ...toolDisplay('group'),
    async execute(call, args, signal, _update, ctx) {
      const input = groupAction.parse(args);
      const store = options.store(ctx);
      const actor = coordinator(ctx, store.view());
      try {
        signal?.throwIfAborted();
        return response(store.applyPlan(actor, call, { tool: 'group', input }, (state, db) => {
          let result: LogicalGroup;
          if (input.action === 'create') {
            const { name, groupId, purpose, memberNames } = input;
            const id = groupId ?? name;
            if (!id) throw new PlanError('Supply a group name or groupId.');
            const branch = roleName(id, 'Branch');
            if (name && roleName(name, 'Branch') !== branch) throw new PlanError('At creation the name must match the groupId.');
            result = createPlanGroup(state, branch, { purpose, memberNames: (memberNames ?? []).map(member => roleName(member, 'Expert')) });
          } else if (input.action === 'revise') {
            const { action: _action, groupId, planRev, name, ...definition } = input;
            if (definition.memberNames) definition.memberNames = definition.memberNames.map(member => roleName(member, 'Expert'));
            result = revisePlanGroup(state, groupId, planRev, definition, name && roleName(name, 'Branch'));
          } else if (input.action === 'discard') {
            result = discardPlanGroup(state, input.groupId, input.planRev, input.reason, db);
          } else {
            result = pausePlanGroup(state, input.groupId, input.planRev, input.action === 'pause');
          }
          return { state: 'accepted', group: publicGroup(result, state, true), revision: state.workspace!.goalRev };
        }, (value, revision) => ({ ...value, revision })));
      } catch (error) { return planToolBlocker(error instanceof NamingError ? new PlanError(error.message) : error); }
    },
  });

  if (role === 'coordinator') pi.registerTool<typeof ticket>({
    name: 'ticket', label: prompt('tools/ticket-label'), loadMode: 'essential', approval: 'write', strict: false, parameters: ticket,
    description: prompt('tools/ticket'), ...toolDisplay('ticket'),
    async execute(call, args, signal, _update, ctx) {
      const input = ticketAction.parse(args);
      const store = options.store(ctx);
      const actor = coordinator(ctx, store.view());
      try {
        signal?.throwIfAborted();
        const result = store.applyTicketRecord(actor, call, input, state => {
          const recordBy = state.workspace!.coordinatorMember ?? actor.actorSid;
          if (input.action === 'create') {
            const { groupId, depends, ...fields } = input.spec;
            const entry: TicketRecord = { ...fields, id: randomUUID(), groupId: groupId ?? undefined, depends: depends ?? [],
              recordStatus: input.status ?? 'pending', recordRev: 1, recordBy, recordEpoch: state.workspace!.runEpoch };
            state.tickets.push(entry);
            return publicTicket(entry);
          }
          const entry = state.tickets.find(record => record.id === input.id);
          if (!entry) throw new PlanError(`Unknown ticket record: ${input.id}.`);
          const recordRev = entry.recordRev ?? 0;
          if (input.expectedRecordRev !== recordRev) throw new PlanError(`Stale ticket ${input.id}; current recordRev is ${recordRev}.`);
          if (input.action === 'revise') {
            const { groupId, ...fields } = input.spec;
            if (!Object.keys(input.spec).length) throw new PlanError('Supply at least one field to revise.');
            Object.assign(entry, fields);
            if (groupId !== undefined) entry.groupId = groupId ?? undefined;
          } else {
            const status: TicketRecordStatus = input.action === 'cancel' ? 'cancelled' : input.status;
            entry.recordStatus = status;
            if (input.action === 'cancel') entry.reason = input.reason;
            else if (status !== 'cancelled') delete entry.reason;
          }
          entry.recordBy = recordBy;
          entry.recordEpoch = state.workspace!.runEpoch;
          entry.recordRev = recordRev + 1;
          return publicTicket(entry);
        });
        return response({ state: 'accepted', id: result.id, ticket: result });
      } catch (error) { return planToolBlocker(error); }
    },
  });

  function readPlans(ctx: ExtensionContext, state: Board, input: PlanSelectors, single = false) {
    const { all, id, groupId, executionId, member } = input;
    const filtered = id !== undefined || groupId !== undefined || executionId !== undefined || member !== undefined;
    if (all && filtered) throw new PlanError('Select all plans or filter by member, groupId, executionId, and ticket id.');
    const main = ctx.agent.kind === 'main' && ctx.agent.depth === 0;
    if (main && single) return [];
    const rows = main ? publicPlans(state) : viewTodos(state, todoOwner(state, options.authorizeTodo(ctx, state)), { all: all || filtered });
    if (!filtered) return rows;
    const refs = id && recordReferences(state, id);
    return rows.filter(plan => (!groupId || plan.group === groupId || plan.planningGroupId === groupId) && (!executionId || plan.executionId === executionId) &&
      (!member || plan.member === teamMemberName(member)) && (!refs || plan.executionId && refs.executionIds.has(plan.executionId) ||
        plan.attemptId && refs.attemptIds.has(plan.attemptId) || plan.legacy && plan.ticket === id));
  }

  const readBoard: ToolDefinition<typeof query>['execute'] = async (_call, args, signal, _update, ctx) => {
    const { detailPath, detailOffset, detailVersion, ...input } = boardAction.parse(args);
    const detail = { detailPath, detailOffset, detailVersion };
    const { teamName } = input;
    const isMain = role === 'main' && ctx.agent.kind === 'main' && ctx.agent.depth === 0;
    if (role === 'main' && !isMain) throw new Error('Only Main may query the project board across teams.');
    if (input.action === 'directory') {
      signal?.throwIfAborted();
      if (!options.directory) throw new Error('Project member discovery is unavailable.');
      return boardResponse({ state: 'directory', teams: options.directory(ctx, teamName) }, detail, input);
    }
    if (isMain && teamName === undefined && options.teams) {
      if (Object.entries(input).some(([key, value]) => key === 'action' ? value !== undefined && value !== 'view' : value !== undefined)) {
        throw new Error('Select a teamName for team board queries.');
      }
      signal?.throwIfAborted();
      const boards = options.teams(ctx).filter(state => state.workspace);
      const reader = options.store(ctx);
      const actor = options.authorize(ctx, 'read', reader.view());
      const conflictRows = reader.readRecovery((_board, db) => branchConflictScopes(db, boards.map(state => state.workspace!.goalId))) ?? [];
      const byTeam = Map.groupBy(conflictRows, conflict => conflict.teamId);
      const teams = boards.map(state => teamOverview(state, actor.actorSid, byTeam.get(state.workspace!.goalId) ?? []));
      return boardResponse({ state: 'project', starting: options.mainStarting?.() ?? false, teams }, detail, input);
    }
    const teamId = isMain && teamName && options.teams ? teamByName(options.teams(ctx), teamName).workspace!.goalId : undefined;
    const assertTeam = (state: Board) => {
      if (teamName !== undefined && (teamNameOf(state) !== teamName || teamId && state.workspace?.goalId !== teamId)) {
        throw new PlanError('The board reader belongs to a different team.');
      }
    };
    if (input.action === 'recovery') {
      if (!isMain) throw new Error('Only Main can read recovery status.');
      try {
        signal?.throwIfAborted();
        if (!options.recoveryStore) throw new PlanError('The host did not admit a recovery status reader for Main.');
        const reader = options.recoveryStore(ctx, teamId);
        assertTeam(reader.view());
        const status = epochRecoveryStatus(reader);
        if (input.groupId && status && !status.branches.some(branch => branch.groupId === input.groupId)) {
          throw new PlanError('No recorded group matches the recovery selector.');
        }
        const { sampledAt, ...report } = publicRecoveryStatus(status, input.groupId);
        // The time of this read must not invalidate a continuation of unchanged evidence.
        return boardResponse(report, detail, input, sampledAt);
      } catch (error) { return planToolBlocker(error); }
    }
    const store = options.store(ctx, teamId);
    if (input.action === 'roles') {
      const authorizeDiscovery = () => store.read(state => {
        assertTeam(state);
        const actor = options.authorize(ctx, 'read', state);
        const ws = state.workspace;
        if (role !== 'coordinator' || !ws?.coordinator || state.closed || actor.attempt || actor.actorSid !== ws.coordinator.session) {
          throw new PlanError('Only the current coordinator may discover OMP roles.');
        }
        return { goalId: ws.goalId, runEpoch: ws.runEpoch };
      });
      try {
        const before = authorizeDiscovery();
        if (!options.discoverRoles) throw new PlanError('The host did not provide OMP role discovery.');
        signal?.throwIfAborted();
        const roles = await options.discoverRoles();
        signal?.throwIfAborted();
        const after = authorizeDiscovery();
        if (before.goalId !== after.goalId || before.runEpoch !== after.runEpoch) throw new PlanError('The coordinator run changed during role discovery.');
        return boardResponse({ roles }, detail, input);
      } catch (error) { return planToolBlocker(error); }
    }
    signal?.throwIfAborted();
    const reportIssueAvailable = (state?: Board) => options.reportIssueAvailable?.(ctx, state) ?? pi.getActiveTools().includes('report_issue');
    const startup = (state?: Board) => boardResponse({ ...mainStartup(state, options.mainStarting?.(teamId), input.action === 'diagnostics'),
      ...(teamName && { teamId, teamName, recoveryQuery: { action: 'recovery', teamName } }),
      ...(input.action === 'diagnostics' && { reportIssue: diagnosticReportState(reportIssueAvailable(state)) }) }, {}, input);
    const project = (state: Board, db: Database) => {
      assertTeam(state);
      const actor = options.authorize(ctx, 'read', state);
      const foreignMain = isMain && state.hostMainSid !== actor.actorSid;
      if (foreignMain && teamName === undefined) return startup(state);
      if (input.action === 'history') {
        const archived = historicalCommitments(db, state.workspace!.goalId, input.cursor, input.limit);
        return boardResponse(archived, detail, input);
      }
      if (input.action === 'plans') return boardResponse({ plans: readPlans(ctx, state, input) }, detail, input);
      if (input.action === 'plan') return boardResponse({ plan: readPlans(ctx, state, {}, true)[0] ?? null }, detail, input);
      if (input.action === 'receipt') {
        const { goalId, runEpoch } = state.workspace!;
        const { attemptId, key } = input;
        // The store checks session and attempt lineage, including a sealed attempt's own receipts.
        const receipt = store.receipt({ goalId, runEpoch, actorSid: actor.actorSid }, attemptId, key);
        return boardResponse({ receipt: receipt ? { attemptId, key, state: receipt.state, kind: receipt.kind, legacy: receipt.legacy,
          result: workspaceReceiptDetails(store, receipt, db), publishedRevision: receipt.publishedRevision } : null }, detail, input);
      }
      const attempt = actor.attempt && requireActiveAttempt(state, actor.attempt, actor.actorSid);
      if (input.action === 'diagnostics') {
        if (attempt && input.groupId && input.groupId !== attempt.group) throw new Error('Diagnostics for another branch are not authorized.');
        const groupId = attempt?.group ?? input.groupId;
        if (groupId) logicalGroup(state, groupId);
        return boardResponse(localDiagnostics(state, db, reportIssueAvailable(state), groupId, attempt, foreignMain), detail, input);
      }
      const visible = (scope?: string) => !attempt || attempt.group === scope;
      const selectedTeam = isMain ? { teamName: teamNameOf(state) } : undefined;
      if (input.action === 'delivery') {
        if (attempt) throw new PlanError('Only Main and the coordinator may inspect team delivery.');
        const delivery = readTeamDelivery(db, state.workspace!.goalId, input.key);
        return delivery ? boardResponse(delivery, detail, input) : response({ delivery: null });
      }
      const reportScope = JSON.stringify([state.workspace?.goalId, state.workspace?.runEpoch, role, ctx.agent.kind,
        actor.actorSid, attempt?.attemptId, attempt?.authRev, attempt?.group]);
      if (input.action === 'report') {
        const batch = 'batchId' in input ? state.sealedBatches?.find(batch => batch.batchId === input.batchId) : undefined;
        const executionId = 'executionId' in input ? input.executionId : batch?.ticketId;
        const attemptId = 'attemptId' in input ? input.attemptId : batch?.producerAttemptId;
        const execution = executionId && executions(state).find(row => row.id === executionId);
        const entry = execution ? execution.history.find(entry => entry.attemptId === attemptId) : undefined;
        const report = 'batchId' in input ? batch && batchReport(batch, entry) :
          visibleReport(entry, !attempt || executionId === attempt.id);
        if (!report || !entry || !executionId || !db) {
          if (detailPath !== undefined || detailOffset !== undefined || detailVersion !== undefined) {
            throw new Error('No public board detail at that path.');
          }
          return response({ reportAvailable: false });
        }
        return boardReportResponse(boardReportDetail(report, input, reportScope), detail, () => {
          const original = readExecutionReportText(db, state, executionId, entry);
          if (!original) throw new Error('The recorded original report is unavailable.');
          return original;
        });
      }
      const groupId = input.groupId;
      if (groupId) logicalGroup(state, groupId);
      const virtual = !!state.workspace?.nativeScope || !!state.groups?.some(group => group.kind);
      const view = input.action === 'changes' || input.action === 'inputs' || input.action === 'conflicts' ? input.action :
        'view' in input ? input.view : undefined;
      const cursor = 'cursor' in input ? input.cursor : undefined;
      const limit = 'limit' in input ? input.limit : undefined;
      const page = { attempt, groupId, view, cursor, limit };
      const id = 'id' in input ? input.id : undefined;
      const selectedExecution = 'executionId' in input ? input.executionId : undefined;
      if (view || cursor !== undefined || limit !== undefined) {
        if (id || selectedExecution) throw new Error('Ticket and execution filters are supported only for board snapshots.');
        if (virtual) {
          if (attempt && groupId && groupId !== attempt.group) throw new Error('Another branch’s private operations are not visible.');
          const originalKey = input.action === 'conflicts' ? input.key : undefined;
          return boardResponse(branchPage(state, db, view, attempt?.group ?? groupId, cursor, limit, originalKey), detail, input);
        }
        return boardResponse(collaborationPage(state, db, page), detail, input);
      }
      const refs = id && recordReferences(state, id);
      const executionRows = executions(state);
      const canSupervise = !attempt && (actor.actorSid === state.workspace?.coordinator?.session || ctx.agent.kind === 'main' && ctx.agent.depth === 0);
      const supervision = canSupervise ? state.supervision : undefined;
      const gitReport = canSupervise ? reportedGit(state) : undefined;
      const jobs = canSupervise && !foreignMain ? options.nativeTasks?.(ctx, state) : undefined;
      const filtered = id !== undefined || selectedExecution !== undefined || groupId !== undefined;
      const relevant = filtered ? executionRows.filter(row => (!groupId || row.groupId === groupId || row.planningGroupId === groupId) &&
        (!selectedExecution || row.id === selectedExecution) && (!refs || refs.executionIds.has(row.id) ||
          row.active?.attemptId && refs.attemptIds.has(row.active.attemptId) ||
          row.history.some(entry => entry.attemptId && refs.attemptIds.has(entry.attemptId)))) : executionRows;
      const executionIds = jobs && filtered ? new Set(relevant.map(row => row.id)) : undefined;
      const coordinator = state.workspace?.coordinator && state.workspace.coordinatorMember;
      const launch = state.workspace?.coordinatorLaunch;
      const parent = role === 'coordinator' && launch?.phase === 'admitted' && launch.runEpoch === state.workspace?.runEpoch
        ? launch.parent : undefined;
      const experts = executionRows.flatMap(row => {
        const active = row.active;
        return active?.state === 'active' && active.sid && active.runEpoch === state.workspace?.runEpoch &&
          !attemptSuperseded(state, row, active) ? [publicAttempt(state, row, active, visible(row.groupId))] : [];
      });
      let handedOff: Map<string, RecordEntry> | undefined;
      const publicExecutions = relevant.map(row => {
        const groupAccess = visible(row.groupId);
        return { executionId: row.id, name: executionMemberName(row), groupId: row.groupId, planningGroupId: row.planningGroupId, status: executionStatus(row, state),
          active: row.active && publicAttempt(state, row, row.active, groupAccess),
          history: row.history.map(entry => {
            const ownReport = !attempt || row.id === attempt.id;
            const report = visibleReport(entry, ownReport);
            if (entry.batchId && report?.outcome === 'submit') (handedOff ??= new Map()).set(entry.batchId, entry);
            const reportDetail = report && entry.attemptId && boardReportDetail(report,
              { action: 'report', ...selectedTeam, executionId: row.id, attemptId: entry.attemptId }, reportScope);
            return { ...publicAttempt(state, row, entry, groupAccess), reason: ownReport ? entry.reason : undefined,
              report, batchId: entry.batchId, ...(reportDetail && { reportDetail }) };
          }),
        };
      });
      const handoffs = (state.sealedBatches ?? []).filter(batch => (!groupId || batch.sourceGroup === groupId) &&
        (!selectedExecution || batch.ticketId === selectedExecution) && (!refs || refs.handoffIds.has(batch.batchId) ||
          refs.attemptIds.has(batch.producerAttemptId) || refs.executionIds.has(batch.ticketId)))
        .map(batch => {
          const { batchId, sourceGroup, outcome, paths, producerAttemptId, ticketId, sharedRev, realRev, historical, goalRevision, conditionRevisions,
            issuerSuperseded, referencedBatchId } = batch;
          const report = batchReport(batch, handedOff?.get(batchId));
          return { batchId, groupId: sourceGroup, outcome, paths, attemptId: producerAttemptId, executionId: ticketId, sharedRev, realRev, historical,
            goalRevision, conditionRevisions, issuerSuperseded, referencedBatchId,
            ...(report && { reportDetail: boardReportDetail(report, { action: 'report', ...selectedTeam, batchId }, reportScope) }) };
        });
      const selectedAttempts = selectedExecution ? new Set<string>() : undefined;
      const selectedHandoffs = selectedExecution ? new Set(handoffs.map(batch => batch.batchId)) : undefined;
      if (selectedAttempts) {
        for (const row of relevant) {
          if (row.active?.attemptId) selectedAttempts.add(row.active.attemptId);
          for (const entry of row.history) if (entry.attemptId) selectedAttempts.add(entry.attemptId);
        }
      }
      const { text: goal, revision: goalRevision, source, userConditions } = effectiveGoal(state);
      const sampledAt = canSupervise && !foreignMain && state.preparations?.length ? Date.now() : undefined;
      // waitMs is a recorded monotonic observation, not a clock tick on read.
      const jobActivity = canSupervise && state.workspace ? projectPreparations(state, foreignMain ? 'unknown' : preparationOwnerState(state), filtered ? row =>
        (!groupId || row.group === groupId) && (!selectedExecution || row.executionId === selectedExecution) &&
        (!refs || !!row.executionId && refs.executionIds.has(row.executionId) || !!row.attemptId && refs.attemptIds.has(row.attemptId)) : undefined) : undefined;
      const branchConflicts = virtual ? branchConflictScopes(db, [state.workspace!.goalId], attempt?.group ?? groupId)
        .filter(conflict => state.groups?.some(group => group.groupId === conflict.groupId && group.state !== 'discarded')) : undefined;
      return boardResponse({ teamId: state.workspace?.goalId, teamName: teamNameOf(state), projectGoal: state.projectGoal ?? state.goal,
        teamTask: state.goal, goal, goalPlan: state.goalPlan, goalRevision, goalSource: source && { kind: source.kind, feedbackId: source.feedbackId },
        ...(isMain && { owned: !foreignMain, liveJobEvidence: jobs ? 'observed' : 'unverified' }),
        userConditions,
        completion: state.goalCompletions?.find(record => record.revision === state.goalPlan?.revision),
        paused: state.paused, closed: state.closed, workspace: publicWorkspace(state),
        members: { main: parent && { member: parent, address: `agent://${parent}` },
          coordinator: coordinator && { member: teamMemberName(coordinator), address: `agent://${coordinator}` }, experts },
        supervision,
        requiredChecks: canSupervise ? publicRequiredChecks(state) : undefined,
        reportedGit: gitReport,
        delivery: canSupervise ? state.teamDelivery : undefined,
        deliveryPending: canSupervise ? state.teamDeliveryPending : undefined,
        groups: (state.groups ?? []).filter(group => !groupId || group.groupId === groupId)
          .map(group => publicGroup(group, state, visible(group.groupId))),
        tickets: state.tickets.filter(ticket => (!id || id === ticket.id) && (!groupId || groupId === ticket.groupId) &&
          (!selectedExecution || ticket.executionIds?.includes(selectedExecution) ||
            ticket.attemptIds?.some(attemptId => selectedAttempts?.has(attemptId)) ||
            ticket.handoffIds?.some(batchId => selectedHandoffs?.has(batchId)))).map(publicTicket),
        executions: publicExecutions,
        plans: publicPlans(state).filter(plan => (!groupId || plan.group === groupId || plan.planningGroupId === groupId) &&
          (!selectedExecution || plan.executionId === selectedExecution) && (!refs ||
            plan.executionId && refs.executionIds.has(plan.executionId) || plan.attemptId && refs.attemptIds.has(plan.attemptId) ||
            plan.legacy && plan.ticket === id)),
        ompTasks: jobs && publicOmpTasks(state, jobs).filter(task => !executionIds || executionIds.has(task.executionId)),
        jobActivity,
        handoffs, branchConflicts, collaboration: virtual || (groupId && !visible(groupId)) ? undefined : collaborationPage(state, db, page),
        controlMode: state.control?.mode, feedback: canSupervise ? feedbackStatus(state) : undefined,
        recovery: canSupervise ? state.publicationPending : undefined,
      }, detail, input, sampledAt);
    };
    return isMain ? store.readRecovery(project) ?? startup() : store.read(project);
  };

  pi.registerTool<typeof board>({
    name: 'board', label: prompt('tools/board-label'), loadMode: 'essential', approval: 'read', strict: false, parameters: board,
    get description() { return prompt('tools/board', { role, messaging, tools: pi.getActiveTools() }); },
    ...toolDisplay('board'), execute: readBoard,
  });
  pi.registerTool<typeof query>({
    name: 'board_query', label: prompt('tools/board-query-label'), loadMode: 'essential', approval: 'read', strict: false, parameters: query,
    description: prompt('tools/board-query', {
      role, actions: queryActions, detailInstructions: prompt('events/board-detail-instructions'),
    }),
    ...toolDisplay('board_query'), execute: readBoard,
  });
  return () => pi.registerTool<typeof todo>({
    name: 'team_todo', label: prompt('tools/team-todo-label'), loadMode: 'essential', approval: 'read', strict: false, parameters: todo,
    description: prompt('tools/team-todo'), ...toolDisplay('team_todo'),
    async execute(call, args, signal, _update, ctx) {
      const input = todoAction.parse(args);
      const store = options.store(ctx);
      try {
        if (!('list' in input) && !('revision' in input)) {
          const { op: _op, ...selectors } = input;
          return boardResponse({ plans: store.read(state => readPlans(ctx, state, selectors)) }, {}, { action: 'plans', ...selectors });
        }
        const state = store.view();
        const actor = options.authorizeTodo(ctx, state);
        const workspace = state.workspace;
        if (!workspace) throw new PlanError('A live workspace goal is required.');
        signal?.throwIfAborted();
        const plan = store.applyTodo({ goalId: workspace.goalId, runEpoch: workspace.runEpoch, actorSid: actor.actorSid }, call, input,
          current => todoOwner(current, actor));
        const planningGroupId = plan.executionId ? executions(state).find(row => row.id === plan.executionId)?.planningGroupId : undefined;
        return boardResponse({ plan: publicTodo(plan, false, planningGroupId) }, {}, { action: 'plan' });
      } catch (error) {
        if (error instanceof TodoRevisionError) {
          return { ...response({ state: 'blocked', code: 'PLAN_REVISION_CHANGED', revision: error.revision, message: error.message }), isError: true };
        }
        return planToolBlocker(error);
      }
    },
  });
}
