import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';
import { reconcileGroupInputs } from './agreements.ts';
import { analyzeProject, prepareBaseline, type Baseline } from './baseline.ts';
import { retireFailedAttemptDrafts } from './cancel-drafts.ts';
import {
  assignDiagnosis, chooseAlternative, decideFeedback, declareAlternatives, recordTeamDecision, resolveDiagnosis, resolveEscalation,
} from './control.ts';
import { deliverProject, deliveryStatus } from './delivery.ts';
import { response } from './dispatch.ts';
import { finishWorkspace, freezeStatus } from './freeze.ts';
import { reviseGoalPlan } from './plan.ts';
import { goalPlanSchema, planToolBlocker } from './plan-tools.ts';
import { publicationRecovery } from './publication-state.ts';
import type { WorkspaceIntent, WorkspaceLease, WorkspaceStore } from './workspace-store.ts';
import { assertWorkspaceAvailable, type Workspace } from './workspace.ts';

export interface ProjectAuthority {
  root: string;
  store: WorkspaceStore;
  lease: WorkspaceLease;
  approval?: string;
  provider?: Workspace;
  ensureProvider?(): Promise<Workspace>;
}

function baselineReport(baseline: Baseline) {
  return { state: 'prepared', root: baseline.root, targetRef: baseline.targetRef, head: baseline.head,
    tree: baseline.tree, initialization: baseline.initialization, exclusions: baseline.workingTree.exclusions };
}

export function registerProjectTool(pi: ExtensionAPI, authority: () => ProjectAuthority, p1Enabled = false) {
  const z = pi.zod;
  const strings = z.array(z.string());
  const number = z.number().int().positive();
  const expectedGoalRev = z.number().int().nonnegative();
  const baseActions = ['analyze', 'prepare', 'revise', 'status', 'finish'] as const;
  const goal = goalPlanSchema(z);
  const scope = z.object({ conditionIds: strings.optional(), ticketIds: strings.optional(), groupIds: strings.optional(),
    outputs: z.array(z.object({ ticketId: z.string(), output: z.string() }).strict()).optional() }).strict().optional();
  const reviewChecks = z.array(z.object({ criterion: z.string(), check: z.string() }).strict()).optional();
  const disposition = z.enum(['accept', 'decline', 'defer', 'supersede']);
  const strategy = z.enum(['split', 'reroute', 'user-decision']);
  const baseFields = { approval: z.string().optional(), revision: expectedGoalRev.optional(), goal: goal.optional() };
  const p0 = z.object({ action: z.enum(baseActions), ...baseFields }).strict();
  const p1 = z.union([
    z.object({ action: z.enum(['analyze', 'status', 'reconcile']) }).strict(),
    z.object({ action: z.literal('prepare'), approval: z.string().optional() }).strict(),
    z.object({ action: z.literal('revise'), revision: expectedGoalRev, goal }).strict(),
    z.object({ action: z.literal('finish'), message: z.string(), reviewTicketId: z.string().optional(), reviewChecks }).strict(),
    z.object({ action: z.literal('decide'), id: z.string(), reason: z.string(), expectedGoalRev }).strict(),
    z.object({ action: z.literal('decide'), feedbackIds: z.array(number), expectedGoalRev, reason: z.string(),
      disposition, successorIds: strings.optional(), replacementId: number.optional(), scope }).strict(),
    z.object({ action: z.literal('alternatives'), id: z.string(), groups: strings, criteria: strings }).strict(),
    z.object({ action: z.literal('choose'), id: z.string(), groupId: z.string(), reason: z.string(), evidence: strings, feedbackId: number.optional() }).strict(),
    z.object({ action: z.literal('diagnose'), ticketId: z.string(), diagnosticTicketId: z.string(), version: number }).strict(),
    z.object({ action: z.literal('retireFailedDrafts'), ticketId: z.string(), version: number, attemptId: z.string(), reason: z.string() }).strict(),
    z.object({ action: z.literal('rework'), ticketId: z.string(), version: number, plan: z.string(), changes: z.string(),
      verification: z.string() }).strict(),
    z.object({ action: z.literal('escalate'), ticketId: z.string(), version: number,
      strategy, reason: z.string(), successorIds: strings.optional(),
      feedbackId: number.optional() }).strict(),
  ]);
  const parameters = p1Enabled ? z.object({
    action: z.enum([...baseActions, 'reconcile', 'decide', 'alternatives', 'choose', 'diagnose', 'retireFailedDrafts', 'rework', 'escalate'] as const),
    ...baseFields, message: z.string().optional(), reviewTicketId: z.string().optional(), reviewChecks,
    id: z.string().optional(), reason: z.string().optional(), expectedGoalRev: expectedGoalRev.optional(),
    feedbackIds: z.array(number).optional(), disposition: disposition.optional(), successorIds: strings.optional(), replacementId: number.optional(), scope,
    groups: strings.optional(), criteria: strings.optional(), groupId: z.string().optional(), evidence: strings.optional(), feedbackId: number.optional(),
    ticketId: z.string().optional(), diagnosticTicketId: z.string().optional(), attemptId: z.string().optional(), version: number.optional(), plan: z.string().optional(),
    changes: z.string().optional(), verification: z.string().optional(), strategy: strategy.optional(),
  }).strict() : p0;
  pi.registerTool<typeof parameters>({
    name: 'project', label: 'Prepare the shared workspace project', loadMode: 'essential', approval: 'write', parameters,
    description: process.env.OMP_CONDUCTOR_P2 === '1'
      ? 'Coordinator only. Analyze or prepare the real Git baseline, inspect status or unresolved intents, revise goals, decide feedback and manage rework. Finish verifies the actual team-only tree and commits it to the real local branch, preserving user changes. Never pushes. Report only a closed receipt as delivered.'
      : p1Enabled
      ? 'Coordinator only. Analyze and prepare the real Git baseline; inspect status or the recovery journal; revise the goal; record actual feedback or a named decision; manage alternatives and targeted rework; or verify the exact Git candidate with a proposed commit message. retireFailedDrafts removes only eligible drafts of a specific verified failed attempt before redispatch, without canceling the ticket. P1 finish does not commit, stage, modify the real worktree, or close the goal.'
      : 'Analyze the real Git project; prepare a fixed baseline; inspect provider status; or revise the current goal using its revision. P0 cannot publish or create a final delivery commit.',
    async execute(call, args, signal) {
      const input = p1Enabled ? p1.parse(args) : p0.parse(args);
      const current = authority();
      const { root, store, lease, provider, approval } = current;
      store.assertLease(lease);
      const board = store.view();
      const workspace = board.workspace!;
      const actor = { goalId: lease.goalId, runEpoch: lease.runEpoch, actorSid: lease.session };
      const { action } = input;
      const isP1 = workspace.phase === 'P1';
      if (action === 'analyze') return response(analyzeProject(root));
      if (action === 'status') return response({ workspace: { goalId: actor.goalId, runEpoch: actor.runEpoch,
        goalRev: workspace.goalRev, mode: workspace.mode, baselineId: workspace.baselineId },
        provider: provider && await provider.status(),
        ...(isP1 ? { mainRev: workspace.head, targetRef: workspace.targetRef, freeze: freezeStatus(board),
          delivery: deliveryStatus(board), recovery: board.publicationPending } : {}) });
      if (action === 'reconcile') {
        if (!isP1) throw new Error('Publication recovery requires P1.');
        const pending = publicationRecovery(store, lease);
        if (workspace.p2) {
          const initialization = store.pendingInitialization(actor);
          return response({ state: board.delivery?.state === 'pending' || pending || initialization ? 'recovery_required' : 'clear',
            pending, initialization: initialization?.opKey, delivery: deliveryStatus(board), journalOnly: true,
            nextActions: ['Main can run /reconcile after the executor stops. Never replay an uncertain operation.'] });
        }
        return response(pending ? { state: pending.disposition, pending, journalOnly: true,
          nextActions: ['Preserve the worktree and original intent. P1 does not continue or terminate a partial publication.'] }
          : { state: 'clear', pending: null });
      }
      if (action === 'finish') {
        if (!isP1 || !('message' in input)) throw new Error('P0 cannot publish a contribution or create a delivery commit. Report the verified previews separately.');
        const payload = { tool: 'project', input };
        const previous = store.receipt(actor, 'coordinator', call);
        if (previous) return response(store.applyPlan(actor, call, payload, () => previous.result));
        try {
          store.assertTarget(lease);
          signal?.throwIfAborted();
          const live = provider ?? await current.ensureProvider?.();
          if (!live) throw new Error('A verified workspace provider is required to freeze the Git candidate.');
          if (workspace.p2) return response(await deliverProject(store, live, lease, call, input, signal));
          const result = await finishWorkspace(store, live, lease, {
            message: input.message, reviewTicketId: input.reviewTicketId, reviewChecks: input.reviewChecks, signal,
          });
          return response(store.applyPlan(actor, call, payload, state => ({ ...result, revision: state.workspace!.goalRev,
            receipt: { attemptId: 'coordinator', key: call } })));
        } catch (error) { return planToolBlocker(error); }
      }
      if (action === 'retireFailedDrafts') {
        if (!isP1) throw new Error('Retiring failed attempt drafts requires P1.');
        const { ticketId, version, attemptId, reason } = input;
        try {
          return response(await retireFailedAttemptDrafts(store, provider, lease, { opKey: call, ticketId, version, attemptId, reason }, signal));
        } catch (error) { return planToolBlocker(error); }
      }
      if (action !== 'prepare') {
        try {
          return response(store.applyPlan(actor, call, input, (state, db) => {
            if (input.action === 'revise') {
              if (input.revision === undefined || !input.goal) throw new Error('Provide the current goal revision and revised goal definition.');
              const goal = reviseGoalPlan(state, input.revision, input.goal);
              if (!isP1) return goal;
              reconcileGroupInputs(state, db);
              return { state: 'accepted', receipt: { attemptId: 'coordinator', key: call },
                blockers: [], nextActions: [], goalPlan: goal };
            }
            if (!isP1) throw new Error('This coordination action requires P1.');
            const result = input.action === 'decide' ? 'feedbackIds' in input
              ? { feedback: decideFeedback(state, input, db) } : { decision: recordTeamDecision(state, input) }
              : input.action === 'alternatives' ? { alternative: declareAlternatives(state, input) }
                : input.action === 'choose' ? { alternative: chooseAlternative(state, input, db) }
                  : input.action === 'diagnose' ? { diagnosis: assignDiagnosis(state, input) }
                    : input.action === 'rework' ? { diagnosis: resolveDiagnosis(state, input) }
                      : input.action === 'escalate' ? { escalation: resolveEscalation(state, input) } : undefined;
            if (!result) throw new Error('Unsupported project action.');
            return { state: 'accepted', receipt: { attemptId: 'coordinator', key: call }, blockers: [], nextActions: [], ...result };
          }, isP1 ? (value, revision) => ({ ...value, revision }) : undefined));
        } catch (error) {
          if (!isP1) throw error;
          return planToolBlocker(error);
        }
      }
      if (workspace.baselineId) return response(baselineReport(store.baseline()));
      await assertWorkspaceAvailable();
      signal?.throwIfAborted();
      store.assertLease(lease);
      const analysis = analyzeProject(root);
      const pending = store.pendingInitialization(actor);
      const payload = pending?.payload;
      const previousDigest = payload && typeof payload === 'object' && 'digest' in payload && typeof payload.digest === 'string'
        ? payload.digest : undefined;
      const digest = analysis.initialization?.digest ?? previousDigest;
      const requestedApproval = 'approval' in input ? input.approval : undefined;
      let intent: WorkspaceIntent | undefined;
      if (pending) {
        if (!digest || digest !== previousDigest) throw new Error('The pending initialization does not match the current Git proposal.');
        intent = pending;
      } else if (digest) {
        if (digest !== approval || requestedApproval !== digest) {
          throw new Error('An exact user-approved initialization digest from the launcher is required; tool arguments alone are not authorization.');
        }
        if (analysis.initialization?.blockers.length) throw new Error(analysis.initialization.blockers.join('; '));
        intent = { ...actor, attemptId: 'coordinator', opKey: `initialize:${digest}`,
          expectedRevision: store.view().workspace!.goalRev, kind: 'initialization' };
        store.beginIntent(intent, { digest });
      } else if (requestedApproval) throw new Error('Existing Git history needs no initialization approval.');
      const baseline = prepareBaseline(root, digest || undefined);
      store.setBaseline(baseline, lease, intent);
      return response(baselineReport(baseline));
    },
  });
}