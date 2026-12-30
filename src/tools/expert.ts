import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { directoryIdentity } from '../baseline/baseline-git.ts';
import { assertWorkNotCancelled, closeAttempt, planExecution, requireActiveAttempt, type SharedAssignment } from '../planning/plan.ts';
import type { Board } from '../planning/model.ts';
import { prompt } from '../resources/prompts.ts';
import { assertReceiptPayload, type WorkspaceIntent, type WorkspaceReceipt, type WorkspaceStore } from '../storage/workspace-store.ts';
import { toolDisplay } from '../ui/tool-renderer.ts';
import { pushBranch, saveBranch, type BranchPushResult, type BranchSaveResult } from '../workspace/branch-state.ts';
import { ContributionError } from '../workspace/contribution-error.ts';
import { assertHealthyView } from '../workspace/provider.ts';
import { workspaceBackend, WorkspaceError, type Workspace } from '../workspace/workspace.ts';
import { workspaceReceiptDetails } from './receipt.ts';
import { response } from './response.ts';

export class SharedExpert {
  private readonly sid: string;
  private readonly parent: string | undefined;
  private readonly teamId: string | undefined;
  private handoff = Promise.resolve();

  constructor(readonly store: WorkspaceStore, readonly workspace: Workspace, readonly attempt: SharedAssignment,
    ctx: ExtensionContext, private readonly diskIdentity: string, private readonly notifyDeparture?: () => Promise<void>) {
    this.sid = ctx.sessionManager.getSessionId();
    this.parent = ctx.agent.parentId;
    this.teamId = store.view().workspace?.goalId;
  }

  identity(ctx: ExtensionContext, board: Board) {
    const { attempt } = this;
    const actorSid = ctx.sessionManager.getSessionId();
    const ws = board.workspace;
    if (ctx.agent.kind !== 'sub' || ctx.agent.id !== attempt.member || ctx.agent.parentId !== this.parent ||
        ctx.cwd !== attempt.cwd || actorSid !== this.sid || !ws || ws.goalId !== this.teamId || ws.runEpoch !== attempt.runEpoch) {
      throw new Error('Expert session does not match the bound workspace identity.');
    }
    const execution = planExecution(board, attempt.id);
    if (execution.active?.attemptId === attempt.attemptId) {
      if (board.closed || ws.coordinator?.session !== attempt.parentSid || ws.coordinatorMember !== this.parent) {
        throw new Error('The workspace duty no longer belongs to the current coordinator.');
      }
      requireActiveAttempt(board, attempt, actorSid);
    } else if (!execution.history.some(a => a.attemptId === attempt.attemptId && a.sid === actorSid && a.runEpoch === attempt.runEpoch)) {
      throw new Error('This session has no current duty or retained receipt permission.');
    }
    return { actorSid, member: attempt.member, groupId: attempt.group, attempt };
  }

  async health(cwd: string) {
    const { attempt } = this;
    if (cwd !== attempt.cwd || directoryIdentity(cwd) !== this.diskIdentity) throw new Error('Workspace path identity changed.');
    const status = await this.workspace.status();
    const view = status.views[attempt.group];
    if (status.backend !== workspaceBackend || status.epoch !== attempt.runEpoch || !view || view.cwd !== attempt.cwd ||
        view.rootIdentity !== attempt.rootIdentity || view.generation !== attempt.generation) {
      throw new WorkspaceError('PROVIDER_LOST', 'The current provider does not own the bound workspace root.');
    }
    assertHealthyView(status, attempt.group);
    return { view, instance: status.instance };
  }

  runHandoff<T>(run: () => Promise<T>): Promise<T> {
    const result = this.handoff.then(run);
    this.handoff = result.then(() => {}, () => {});
    return result;
  }

  async shutdown() {
    await this.handoff;
    await this.notifyDeparture?.();
  }
}

type HandoffReport = ({ outcome: 'blocked' } | { outcome: 'submit'; kind: 'report' }) & {
  summary: string;
  evidence: string[];
};

type FileResult = {
  outcome: 'ready' | 'submit';
  kind: 'files';
  disposition: 'saved' | 'merged' | 'no_change' | 'pending' | 'conflict';
  paths: string[];
  save?: BranchSaveResult;
  push?: BranchPushResult;
};

export function applyExpertReport(store: WorkspaceStore, intent: WorkspaceIntent, attempt: SharedAssignment, report: HandoffReport) {
  return store.applyHandoff(intent, report, board => {
    const claim = requireActiveAttempt(board, attempt, intent.actorSid, true);
    assertWorkNotCancelled(board, claim);
    closeAttempt(board, claim, report.outcome, report.summary, report.evidence);
    return { ...report, disposition: report.outcome === 'blocked' ? 'blocked' : 'report',
      paths: [], goalRevision: claim.goalRevision,
      conditionRevisions: claim.conditionRevisions };
  });
}

function handoffReceipt(store: WorkspaceStore, receipt: WorkspaceReceipt) {
  return response({ ...workspaceReceiptDetails(store, receipt), state: receipt.state,
    attemptId: receipt.attemptId, opKey: receipt.opKey });
}

export function registerHandoff(pi: ExtensionAPI, expert: () => SharedExpert) {
  const z = pi.zod;
  const report = { summary: z.string().refine(value => /\S/.test(value), 'A nonblank summary is required.'),
    opKey: z.string().optional(), evidence: z.array(z.string()).optional() };
  const paths = z.array(z.string()).optional();
  const parameters = z.union([
    z.object({ ...report, outcome: z.literal('ready'), paths }).strict(),
    z.object({ ...report, outcome: z.literal('submit'), kind: z.literal('files'), paths }).strict(),
    z.object({ ...report, outcome: z.literal('submit'), kind: z.literal('report') }).strict(),
    z.object({ ...report, outcome: z.literal('blocked') }).strict(),
  ]);
  pi.registerTool({
    name: 'handoff', label: prompt('tools/handoff-label'), loadMode: 'essential', approval: 'write', strict: false, parameters,
    description: prompt('tools/handoff', { fileSelection: prompt('tools/file-selection') }),
    ...toolDisplay('handoff'),
    execute(call, input, signal, _update, ctx) {
      const { opKey = call, evidence = [], ...request } = parameters.parse(input);
      const payload = { ...request, evidence };
      const session = expert();
      return session.runHandoff(async () => {
        const { store, workspace, attempt } = session;
        const board = store.view();
        const { actorSid } = session.identity(ctx, board);
        const ws = board.workspace!;
        const actor = { actorSid, goalId: ws.goalId, runEpoch: attempt.runEpoch };
        const previous = store.receipt(actor, attempt.attemptId, opKey);
        if (previous) {
          assertReceiptPayload(previous, payload);
          if (previous.kind !== 'handoff' || previous.authRev !== attempt.authRev ||
              previous.mountGeneration !== attempt.generation || previous.rootIdentity !== attempt.rootIdentity) {
            throw new Error('The receipt belongs to another workspace authority.');
          }
          if (previous.state !== 'pending') return handoffReceipt(store, previous);
        }
        if (board.closed || planExecution(board, attempt.id).active?.attemptId !== attempt.attemptId) {
          throw new Error('The workspace attempt is closed; only an existing receipt may be replayed.');
        }
        const authorize = (current: Board) => {
          session.identity(ctx, current);
          const claim = requireActiveAttempt(current, attempt, actorSid, true);
          assertWorkNotCancelled(current, claim);
          return claim;
        };
        authorize(board);
        signal?.throwIfAborted();
        const intent: WorkspaceIntent = { ...actor, attemptId: attempt.attemptId, opKey, kind: 'handoff',
          expectedRevision: ws.goalRev, authRev: attempt.authRev, mountGeneration: attempt.generation, rootIdentity: attempt.rootIdentity };
        if (payload.outcome === 'blocked' || (payload.outcome === 'submit' && payload.kind === 'report')) {
          return handoffReceipt(store, applyExpertReport(store, intent, attempt, payload));
        }

        await session.health(ctx.cwd);
        signal?.throwIfAborted();
        authorize(store.view());
        const lease = { goalId: ws.goalId, runEpoch: attempt.runEpoch, session: attempt.parentSid };
        const branchKey = JSON.stringify([attempt.attemptId, opKey]);
        let receipt = store.beginIntent(intent, payload).receipt;
        if (receipt.state !== 'pending') return handoffReceipt(store, receipt);
        const update = (result: FileResult, state?: 'succeeded' | 'aborted', finish = false) => {
          receipt = store.updateHandoff(receipt, payload, current => {
            // Settling an already accepted branch effect does not authorize a new one.
            const claim = requireActiveAttempt(current, attempt, actorSid, true);
            if (finish) closeAttempt(current, claim, 'submit', payload.summary, evidence);
            return { state, result: { ...result, summary: payload.summary, evidence,
              goalRevision: claim.goalRevision, conditionRevisions: claim.conditionRevisions } };
          });
        };
        const outcome = payload.outcome;
        let result = (receipt.result as FileResult | undefined) ?? { outcome, kind: 'files', disposition: 'pending', paths: [] };
        const failed = (error: unknown) => {
          if (signal?.aborted || !(error instanceof WorkspaceError || error instanceof ContributionError)) throw error;
          return response({ ...result, summary: payload.summary, evidence, code: error.code, reason: error.message,
            affected: error instanceof ContributionError ? error.evidence : undefined, state: 'pending', attemptId: receipt.attemptId, opKey });
        };
        if (!result.save) {
          let save: BranchSaveResult;
          try { save = await saveBranch(store, workspace, lease, attempt.group, attempt.member, payload.paths, branchKey, signal, authorize); }
          catch (error) { return failed(error); }
          result = { ...result, paths: save.paths, save };
          if (outcome === 'ready') {
            update({ ...result, disposition: save.state }, 'succeeded');
            return handoffReceipt(store, receipt);
          }
          update(result);
        }
        authorize(store.view());
        signal?.throwIfAborted();
        let push: BranchPushResult;
        try {
          push = await pushBranch(store, workspace, lease, attempt.group, branchKey, signal, authorize);
        } catch (error) { return failed(error); }
        update({ ...result, paths: push.paths, disposition: push.state, push },
          push.state === 'conflict' ? 'aborted' : 'succeeded', push.state !== 'conflict');
        return handoffReceipt(store, receipt);
      });
    },
  });
}
