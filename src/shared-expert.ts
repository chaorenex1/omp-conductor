import { threadId } from 'node:worker_threads';
import type { Database } from 'bun:sqlite';
import type { AgentToolResult } from '@oh-my-pi/pi-agent-core';
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import type { BashToolDetails } from '@oh-my-pi/pi-coding-agent/tools/details/bash';
import { directoryIdentity } from './baseline-git.ts';
import { assertAttemptDrained, assertAttemptDrainedTransaction, assertSelectionTransaction, assertSelectionCurrent, beginOperation, endOperation, flushOperations,
  selectContribution, type OperationResult } from './contributions.ts';
import type { OperationJob } from './checkpoints.ts';
import { response } from './dispatch.ts';
import type { Board } from './model.ts';
import { assertWriteObservation, beginReadObservation, recordReadObservation } from './observations.ts';
import { closeAttempt, planTicket, requireActiveAttempt, type SharedAssignment } from './plan.ts';
import type { ToolGate } from './shared-boundary.ts';
import { reconcileBashJobs, type NativeJobAudit } from './shared-jobs.ts';
import { nativeIntent } from './shared-policy.ts';
import { assertHealthyView } from './shared-provider.ts';
import { SubmissionCheckError } from './submission-check.ts';
import { WorkspaceError, type Workspace } from './workspace.ts';
import type { WorkspaceIntent, WorkspaceReceipt, WorkspaceStore } from './workspace-store.ts';

const localTools = ['board', 'team_todo', 'wait', 'yield', 'handoff'];

export class SharedExpert {
  private readonly held = new Map<string, number>();
  private busy = 0;
  private reconciling?: Promise<void>;
  private jobFailure?: Error;
  private timer?: ReturnType<ExtensionContext['setInterval']>;
  private readonly sid: string;

  constructor(readonly store: WorkspaceStore, readonly workspace: Workspace, readonly attempt: SharedAssignment,
    private readonly ctx: ExtensionContext, private readonly diskIdentity: string, private readonly jobs?: NativeJobAudit,
    private readonly notifyDeparture?: () => Promise<void>) {
    this.sid = ctx.sessionManager.getSessionId();
  }

  identity(ctx: ExtensionContext, board: Board) {
    const { attempt } = this;
    const actorSid = ctx.sessionManager.getSessionId();
    if (ctx.agent.id !== attempt.member || ctx.agent.name !== attempt.role.toLowerCase() || ctx.agent.depth !== 2 ||
        ctx.agent.parentId !== this.ctx.agent.parentId || ctx.cwd !== attempt.cwd || actorSid !== this.sid ||
        board.workspace?.runEpoch !== attempt.runEpoch || board.workspace.coordinator?.session !== attempt.parentSid) {
      throw new Error('Expert session does not match the bound workspace identity.');
    }
    const ticket = planTicket(board, attempt.id);
    if (ticket.active?.attemptId === attempt.attemptId) requireActiveAttempt(board, attempt, actorSid);
    else if (!ticket.history.some(a => a.attemptId === attempt.attemptId && a.sid === actorSid && a.runEpoch === attempt.runEpoch)) {
      throw new Error('This session has no current duty or retained receipt permission.');
    }
    return { actorSid, member: attempt.member, groupId: attempt.group };
  }

  async health(cwd: string) {
    const { attempt } = this;
    if (cwd !== attempt.cwd || directoryIdentity(cwd) !== this.diskIdentity) throw new Error('Workspace path identity changed.');
    const status = await this.workspace.status();
    const view = status.views[attempt.group];
    if (status.backend !== 'winfsp' || status.epoch !== attempt.runEpoch || !view || view.cwd !== attempt.cwd ||
        view.rootIdentity !== attempt.rootIdentity || view.generation !== attempt.generation) {
      throw new Error('PROVIDER_LOST: the current provider does not own the bound workspace root.');
    }
    assertHealthyView(status, attempt.group);
    return { view, instance: status.instance };
  }

  reconcile() {
    if (!this.held.size || !this.jobs) return Promise.resolve();
    this.reconciling ??= reconcileBashJobs(this.store, this.workspace, this.attempt, this.jobs, { marks: this.held }).then(unresolved => {
      for (const call of this.held.keys()) if (!unresolved.has(call)) this.held.delete(call);
    }).finally(() => {
      this.reconciling = undefined;
      if (!this.held.size && this.timer) { this.ctx.clearTimer(this.timer); this.timer = undefined; }
    });
    return this.reconciling;
  }

  private track(call: string, mark: number, result: AgentToolResult | undefined, success: boolean) {
    const info = result?.details as BashToolDetails | undefined;
    const ids = info?.backgroundJobs?.map(job => job.id) ?? [];
    if (info?.async?.state === 'running') ids.push(info.async.jobId);
    const audit = this.jobs!;
    audit.refresh();
    const job = audit.bashEvidence(call, { ids, owner: this.attempt.member, foregroundSuccess: success }, { after: mark });
    if (!job.ids.length) return;
    this.held.set(call, mark);
    this.timer ??= this.ctx.setInterval(() => {
      void this.reconcile().catch(error => {
        this.jobFailure = error instanceof Error ? error : new Error(String(error));
        if (this.timer) { this.ctx.clearTimer(this.timer); this.timer = undefined; }
      });
    }, 100);
    return job;
  }

  async execute(name: string, cwd: string, execute: Parameters<ToolGate>[2], args: Parameters<ToolGate>[3], editMode?: Parameters<ToolGate>[4]) {
    const [call, raw, signal] = args;
    const input = raw as Record<string, unknown>;
    if (this.jobFailure) throw this.jobFailure;
    await this.reconcile();
    const board = this.store.view();
    this.identity(this.ctx, board);
    if (localTools.includes(name)) return execute(...args);
    const ticket = planTicket(board, this.attempt.id);
    requireActiveAttempt(board, this.attempt, this.sid);
    const intent = await nativeIntent(name, input, cwd, ticket, editMode);
    if (intent.kind === 'message') {
      const target = intent.member;
      if (target === this.attempt.member || (target !== board.workspace?.coordinatorMember && !board.tickets.some(t =>
        t.active?.member === target && t.active.sid && t.active.state === 'active' && t.active.runEpoch === this.attempt.runEpoch))) {
        throw new Error('Message target is not a live member of this workspace run.');
      }
      signal?.throwIfAborted();
      return execute(...args);
    }
    if (intent.kind === 'read') {
      const before = await this.health(cwd);
      const observation = await beginReadObservation(this.store, this.workspace, this.attempt, call, name, input, intent.paths);
      signal?.throwIfAborted();
      const stable = async () => {
        const after = await this.health(cwd);
        return before.instance === after.instance && before.view.seq === after.view.seq &&
          !before.view.writableHandles && !after.view.writableHandles;
      };
      let result: AgentToolResult;
      try { result = await execute(...args); }
      catch (error) {
        try {
          if (await stable()) await recordReadObservation(this.store, this.workspace, this.attempt, observation, undefined);
        } catch { /* Keep the original native rejection if absence cannot be verified. */ }
        throw error;
      }
      if (!await stable()) return flagged(result, 'The native result spans an unverified workspace revision; read again before relying on it.');
      try {
        await recordReadObservation(this.store, this.workspace, this.attempt, observation, result);
      } catch (error) {
        if (error instanceof WorkspaceError && error.code === 'WORKSPACE_IO_FAULT') throw error;
        return flagged(result, String(error));
      }
      return result;
    }
    requireActiveAttempt(board, this.attempt, this.sid, true);
    const attempt = this.attempt;
    if (name === 'bash' && !this.jobs) throw new Error('The native Shell job manager is unavailable; cannot start an untracked command.');
    this.busy++;
    try {
      await this.health(cwd);
      await beginOperation(this.store, this.workspace, attempt, call, intent.paths, signal);
      let result: AgentToolResult | undefined;
      let jobMark: number | undefined;
      let report: OperationResult | undefined;
      let auditError: unknown;
      let healthError: unknown;
      try {
        await this.health(cwd);
        await assertWriteObservation(this.store, this.workspace, attempt, name, input, intent.paths, editMode);
        requireActiveAttempt(this.store.view(), attempt, this.sid, true);
        signal?.throwIfAborted();
        if (name === 'bash') jobMark = this.jobs!.mark();
        result = await execute(...args);
        try { await this.health(cwd); } catch (error) { healthError = error; }
      } finally {
        const info = name === 'bash' ? result?.details as BashToolDetails | undefined : undefined;
        const success = !!result && !result.isError && !signal?.aborted && !info?.exitCode && !info?.timedOut && !healthError;
        const job: OperationJob | undefined = jobMark === undefined ? undefined : this.track(call, jobMark, result, success);
        try {
          report = await endOperation(this.store, this.workspace, attempt, call, success, !!job, job);
        } catch (error) { auditError = error; }
      }
      if (healthError) throw healthError;
      if (auditError instanceof WorkspaceError && auditError.code === 'WORKSPACE_IO_FAULT') throw auditError;
      if (!result) throw new Error('Native operation ended without a verified result.');
      if (!report) return flagged(result, `Native output is retained, but workspace audit did not settle: ${String(auditError)}`);
      return report.status === 'unknown' || report.anomalies.length
        ? flagged(result, 'The native result has unresolved or out-of-scope workspace changes; it is not eligible for submission.', report)
        : result;
    } finally { this.busy--; }
  }

  async drained() {
    await this.reconcile();
    if (this.busy || this.held.size) {
      throw new Error('Workspace writers or jobs are still in flight. Wait for their verified terminal results.');
    }
    await flushOperations(this.store, this.workspace, this.attempt);
    assertAttemptDrained(this.store, this.attempt);
  }

  async shutdown() {
    if (this.timer) { this.ctx.clearTimer(this.timer); this.timer = undefined; }
    try {
      const ticket = planTicket(this.store.view(), this.attempt.id);
      if (ticket.active?.attemptId === this.attempt.attemptId) {
        try {
          await this.drained();
          await this.health(this.ctx.cwd);
          this.store.mutate(board => { closeAttempt(board, this.attempt, 'missing-handoff'); });
        } catch (error) {
          // Startup tools are revoked at shutdown entry. Hand the still-live
          // ledger duty to the supervisor without declaring its writers gone.
          if (!this.notifyDeparture) throw error;
          await this.notifyDeparture();
        }
      }
    } finally { this.jobs?.close(); }
  }
}

function flagged(result: AgentToolResult, message: string, operation?: OperationResult): AgentToolResult {
  return { ...result, content: [...result.content, { type: 'text', text: message }],
    details: operation ? { ...(result.details && typeof result.details === 'object' ? result.details : {}), workspaceOperation: operation }
      : result.details, isError: true };
}

interface HandoffReport {
  outcome: 'submit' | 'blocked';
  summary: string;
  evidence: string[];
}

export function applyExpertReport(store: WorkspaceStore, intent: WorkspaceIntent, attempt: SharedAssignment, report: HandoffReport) {
  return store.applyHandoff(intent, report, (board, db) => {
    requireActiveAttempt(board, attempt, intent.actorSid);
    assertAttemptDrainedTransaction(board, db, attempt);
    if (report.outcome === 'submit' && planTicket(board, attempt.id).access !== 'inspect') {
      throw new Error('Production submission requires a verified contribution selection.');
    }
    closeAttempt(board, attempt, report.outcome, report.summary, report.evidence);
    return { attemptId: attempt.attemptId, opKey: intent.opKey, threadId, outcome: report.outcome,
      disposition: report.outcome === 'submit' ? 'sealed' : 'blocked' };
  });
}

function handoffReceipt(receipt: WorkspaceReceipt) {
  const result = receipt.result as { code?: string; reason?: string } | undefined;
  if (receipt.state === 'aborted' && result?.code === 'CHECK_FAILED') throw Object.assign(new Error(result.reason), { code: result.code });
  return response({ ...result, state: receipt.state, attemptId: receipt.attemptId, opKey: receipt.opKey });
}

export function registerHandoff(pi: ExtensionAPI, expert: () => SharedExpert) {
  const z = pi.zod;
  const parameters = z.object({ outcome: z.enum(['ready', 'submit', 'blocked']), summary: z.string(), evidence: z.array(z.string()),
    paths: z.array(z.string()).optional(), changeIds: z.array(z.string()).optional(), opKey: z.string().optional() }).strict();
  pi.registerTool<typeof parameters>({
    name: 'handoff', label: 'Seal a workspace duty', loadMode: 'essential', approval: 'write', parameters,
    description: 'Use ready to preview selected changes without closing your duty, submit to finish when no unresolved drafts of yours remain, or blocked to report a blocker. Ticket submission checks run on the selected snapshot and cannot be supplied or overridden here. Repeating the same opKey and payload only reads its original result. A preview is not a publication.',
    async execute(call, { opKey = call, ...payload }, signal, _update, ctx) {
      const session = expert();
      const { store, workspace, attempt } = session;
      const board = store.view();
      const { actorSid } = session.identity(ctx, board);
      const ws = board.workspace!;
      const actor = { actorSid, goalId: ws.goalId, runEpoch: attempt.runEpoch };
      const previous = store.receipt(actor, attempt.attemptId, opKey);
      const normalized = JSON.parse(JSON.stringify(payload));
      if (previous) {
        if (!Bun.deepEquals(previous.payload, normalized)) throw new Error('KEY_REUSED: operation key has different content.');
        return handoffReceipt(previous);
      }
      const ticket = planTicket(board, attempt.id);
      const produces = payload.outcome !== 'blocked' && ticket.access === 'produce';
      if (!payload.summary.trim() || (payload.outcome !== 'blocked' && !payload.evidence.some(text => text.trim())) ||
          (payload.outcome === 'ready' && !produces) ||
          (!produces && (payload.paths !== undefined || payload.changeIds !== undefined))) throw new Error('Provide a valid summary, evidence, and selection for the duty.');
      requireActiveAttempt(board, attempt, actorSid, produces);
      await session.drained();
      await session.health(ctx.cwd);
      signal?.throwIfAborted();
      const intent: WorkspaceIntent = { ...actor, attemptId: attempt.attemptId, opKey, kind: produces ? 'contribution' : 'handoff',
        expectedRevision: store.view().workspace!.goalRev, authRev: attempt.authRev, mountGeneration: attempt.generation, rootIdentity: attempt.rootIdentity };
      if (!produces) {
        const receipt = applyExpertReport(store, intent, attempt, { outcome: payload.outcome === 'blocked' ? 'blocked' : 'submit',
          summary: payload.summary, evidence: payload.evidence });
        return handoffReceipt(receipt);
      }
      const opened = store.beginIntent(intent, normalized);
      if (!opened.created) return handoffReceipt(opened.receipt);
      try {
        const selection = await selectContribution(store, workspace, attempt, payload.paths, { changeIds: payload.changeIds, signal });
        assertSelectionCurrent(store, attempt, selection);
        await session.health(ctx.cwd);
        signal?.throwIfAborted();
        const unresolvedOwn = selection.remaining.filter(change => change.attemptId === attempt.attemptId && change.status !== 'generated')
          .map(change => change.id);
        const outcome = payload.outcome;
        const preview = outcome === 'ready' || unresolvedOwn.length > 0;
        const result = { attemptId: attempt.attemptId, opKey, threadId, selection, outcome, unresolvedOwn,
          disposition: preview ? 'preview' : 'sealed' };
        const publish = (state: Board, db: Database) => {
          assertSelectionTransaction(state, db, attempt, selection);
          requireActiveAttempt(state, attempt, actorSid, true);
          if (!preview) closeAttempt(state, attempt, outcome, payload.summary, payload.evidence);
        };
        const receipt = store.settleContribution(intent, result, publish);
        return response({ ...result, state: receipt.state });
      } catch (error) {
        store.settleIntent(intent, 'aborted', error instanceof SubmissionCheckError
          ? { code: error.code, reason: error.message } : { reason: String(error) });
        throw error;
      }
    },
  });
}