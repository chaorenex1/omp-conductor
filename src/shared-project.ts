import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';
import { analyzeProject, prepareBaseline, type Baseline } from './baseline.ts';
import { response } from './dispatch.ts';
import { reviseGoalPlan } from './plan.ts';
import { goalPlanSchema } from './plan-tools.ts';
import type { WorkspaceIntent, WorkspaceLease, WorkspaceStore } from './workspace-store.ts';
import { assertWorkspaceAvailable, type Workspace } from './workspace.ts';

export interface ProjectAuthority {
  root: string;
  store: WorkspaceStore;
  lease: WorkspaceLease;
  approval?: string;
  provider?: Workspace;
}

function baselineReport(baseline: Baseline) {
  return { state: 'prepared', root: baseline.root, targetRef: baseline.targetRef, head: baseline.head,
    tree: baseline.tree, initialization: baseline.initialization, exclusions: baseline.workingTree.exclusions };
}

export function registerProjectTool(pi: ExtensionAPI, authority: () => ProjectAuthority) {
  const z = pi.zod;
  const parameters = z.object({ action: z.enum(['analyze', 'prepare', 'revise', 'status', 'finish']),
    approval: z.string().optional(), revision: z.number().int().nonnegative().optional(), goal: goalPlanSchema(z).optional() }).strict();
  pi.registerTool<typeof parameters>({
    name: 'project', label: 'Prepare the shared workspace project', loadMode: 'essential', approval: 'write', parameters,
    description: 'Analyze the real Git project; prepare a fixed baseline; inspect provider status; or revise the current goal using its revision. P0 cannot publish or create a final delivery commit.',
    async execute(call, input, signal) {
      const { root, store, lease, provider, approval } = authority();
      const board = store.view();
      const workspace = board.workspace!;
      const actor = { goalId: lease.goalId, runEpoch: lease.runEpoch, actorSid: lease.session };
      const { action } = input;
      if (action === 'analyze') return response(analyzeProject(root));
      if (action === 'status') return response({ workspace: { goalId: actor.goalId, runEpoch: actor.runEpoch,
        goalRev: workspace.goalRev, mode: workspace.mode, baselineId: workspace.baselineId }, provider: provider && await provider.status() });
      if (action === 'finish') throw new Error('P0 cannot publish a contribution or create a delivery commit. Report the verified previews separately.');
      if (action === 'revise') {
        if (input.revision === undefined || !input.goal) throw new Error('Provide the current goal revision and revised goal definition.');
        const { revision, goal } = input;
        return response(store.applyPlan(actor, call, input, state => reviseGoalPlan(state, revision, goal)));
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
      let intent: WorkspaceIntent | undefined;
      if (pending) {
        if (!digest || digest !== previousDigest) throw new Error('The pending initialization does not match the current Git proposal.');
        intent = pending;
      } else if (digest) {
        if (digest !== approval || input.approval !== digest) {
          throw new Error('An exact user-approved initialization digest from the launcher is required; tool arguments alone are not authorization.');
        }
        if (analysis.initialization?.blockers.length) throw new Error(analysis.initialization.blockers.join('; '));
        intent = { ...actor, attemptId: 'coordinator', opKey: `initialize:${digest}`,
          expectedRevision: store.view().workspace!.goalRev, kind: 'initialization' };
        store.beginIntent(intent, { digest });
      } else if (input.approval) throw new Error('Existing Git history needs no initialization approval.');
      const baseline = prepareBaseline(root, digest || undefined);
      store.setBaseline(baseline, lease, intent);
      return response(baselineReport(baseline));
    },
  });
}