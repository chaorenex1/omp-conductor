import guidance from '../../prompts/guidance.json';
import type { AgentToolResult } from '@oh-my-pi/pi-agent-core';
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import type { BashToolDetails } from '@oh-my-pi/pi-coding-agent/tools/details/bash';
import type { EvalToolDetails } from '@oh-my-pi/pi-coding-agent/tools/details/eval';
import { directoryIdentity } from '../baseline/baseline-git.ts';
import { saveCollaboration, type ChangeNotice } from '../collaboration/collaboration.ts';
import { assertAttemptDrained, assertAttemptDrainedTransaction, assertDelegatedOperation, awaitOperationAttribution,
  beginOperation, endOperation, flushOperations, type OperationResult } from '../collaboration/contributions.ts';
import type { OperationJob } from '../workspace/checkpoints.ts';
import { response } from './response.ts';
import type { Board } from '../planning/model.ts';
import { assertWriteObservation, beginReadObservation, recordReadObservation } from '../workspace/observations.ts';
import { assertWorkNotCancelled, closeAttempt, planExecution, requireActiveAttempt, type SharedAssignment } from '../planning/plan.ts';
import { prompt } from '../resources/prompts.ts';
import { toolDisplay } from '../ui/tool-renderer.ts';
import { assertHandoffReceiptScope, publishContribution, resumePublicationSync } from '../publication/publication.ts';
import { withNativeSkillRead, type ToolGate } from '../host/boundary.ts';
import { operationJobResult, reconcileNativeJobs, type NativeJobAudit } from '../host/jobs.ts';
import { nativeIntent } from '../host/policy.ts';
import { currentExpertAttempt } from '../host/peer.ts';
import { assertHealthyView } from '../workspace/provider.ts';
import { workspaceReceiptDetails } from './receipt.ts';
import { workspaceBackend, WorkspaceError, type Workspace } from '../workspace/workspace.ts';
import { assertReceiptPayload, type WorkspaceIntent, type WorkspaceReceipt, type WorkspaceStore } from '../storage/workspace-store.ts';

const projectTools = ['board', 'board_query', 'handoff', 'team_todo', 'project'];

function reportedNativeJobs(name: string | undefined, result?: AgentToolResult): string[] | undefined {
  if (name !== 'bash' && name !== 'eval') return;
  const info = result?.details as BashToolDetails | EvalToolDetails | undefined;
  // Foreground parent rows stay hidden from job listings. Their results can
  // still identify running children, including those launched inside eval.
  const ids = info?.backgroundJobs?.map(job => job.id);
  if (info?.async?.state !== 'running') return ids;
  if (!ids) return [info.async.jobId];
  ids.push(info.async.jobId);
  return ids;
}

export class SharedExpert {
  private readonly held = new Map<string, number>();
  private busy = 0;
  private reconciling?: Promise<void>;
  private jobFailure?: Error;
  private unwatchJobs?: () => void;
  private jobChanged = false;
  private jobCheckQueued = false;
  private ending = false;
  private readonly sid: string;

  constructor(readonly store: WorkspaceStore, readonly workspace: Workspace, readonly attempt: SharedAssignment,
    private readonly ctx: ExtensionContext, private readonly diskIdentity: string, private readonly jobs?: NativeJobAudit,
    private readonly notifyDeparture?: () => Promise<void>) {
    this.sid = ctx.sessionManager.getSessionId();
  }

  identity(ctx: ExtensionContext, board: Board) {
    const { attempt } = this;
    const actorSid = ctx.sessionManager.getSessionId();
    if (ctx.agent.kind !== 'sub' || ctx.agent.id !== attempt.member || ctx.agent.name !== attempt.role || ctx.agent.depth !== 2 ||
        ctx.agent.parentId !== this.ctx.agent.parentId || ctx.cwd !== attempt.cwd || actorSid !== this.sid ||
        board.workspace?.runEpoch !== attempt.runEpoch) {
      throw new Error('Expert session does not match the bound workspace identity.');
    }
    const execution = planExecution(board, attempt.id);
    if (execution.active?.attemptId === attempt.attemptId) {
      if (board.closed || board.workspace.coordinator?.session !== attempt.parentSid) {
        throw new Error('The workspace duty no longer belongs to the current coordinator.');
      }
      requireActiveAttempt(board, attempt, actorSid);
    }
    else if (!execution.history.some(a => a.attemptId === attempt.attemptId && a.sid === actorSid && a.runEpoch === attempt.runEpoch)) {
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
      throw new Error('PROVIDER_LOST: the current provider does not own the bound workspace root.');
    }
    assertHealthyView(status, attempt.group);
    return { view, instance: status.instance };
  }

  reconcile() {
    if (!this.held.size || !this.jobs) return Promise.resolve();
    if (this.reconciling) return this.reconciling;
    this.jobChanged = false;
    const marks = new Map(this.held);
    return this.reconciling = reconcileNativeJobs(this.store, this.workspace, this.attempt, this.jobs, { marks }).then(unresolved => {
      for (const call of marks.keys()) if (!unresolved.has(call)) this.held.delete(call);
    }).finally(() => {
      this.reconciling = undefined;
      if (!this.held.size) this.stopWatchingJobs();
      else if (this.jobChanged) this.queueJobCheck();
    });
  }

  private stopWatchingJobs() {
    this.unwatchJobs?.();
    this.unwatchJobs = undefined;
  }

  private queueJobCheck() {
    this.jobChanged = true;
    if (this.ending || this.jobFailure || !this.held.size || this.reconciling || this.jobCheckQueued) return;
    this.jobCheckQueued = true;
    queueMicrotask(() => {
      this.jobCheckQueued = false;
      if (this.ending || !this.jobChanged) return;
      void this.reconcile().catch(error => {
        this.jobFailure = error instanceof Error ? error : new Error(String(error));
        this.stopWatchingJobs();
      });
    });
  }

  private track(name: string | undefined, call: string, mark: number, result: AgentToolResult | undefined, success: boolean) {
    const ids = reportedNativeJobs(name, result) ?? [];
    const audit = this.jobs!;
    audit.refresh();
    const job = audit.operationEvidence(call, { ids, owner: this.attempt.member, foregroundSuccess: success }, { after: mark });
    if (!job.ids.length) return;
    if (operationJobResult(job) !== undefined) return job;
    this.held.set(call, mark);
    if (!this.ending) this.unwatchJobs ??= audit.onChange(() => this.queueJobCheck());
    // The original generation can settle between reading the tool result and
    // installing this hold. Read the retained facts after the ledger records it.
    this.queueJobCheck();
    return job;
  }

  assertCancellationAuthority(board: Board, callerSid: string, outerCall?: string) {
    const ws = board.workspace;
    if (ws?.runEpoch !== this.attempt.runEpoch || ws.coordinator?.session !== this.attempt.parentSid || board.closed) {
      throw new Error('This native job belongs to a different workspace run.');
    }
    if (outerCall !== undefined) assertDelegatedOperation(this.store, this.attempt, outerCall);
    else requireActiveAttempt(board, this.attempt, callerSid);
  }

  async execute(name: string, cwd: string, execute: Parameters<ToolGate>[2], args: Parameters<ToolGate>[3],
    editMode?: Parameters<ToolGate>[4], opaque = false) {
    const board = this.store.view();
    this.identity(this.ctx, board);
    if (!opaque && projectTools.includes(name)) return execute(...args);
    const [call, raw, signal] = args;
    const intent = await nativeIntent(name, raw as Record<string, unknown>, cwd, editMode, opaque);
    if (intent.kind !== 'host') requireActiveAttempt(board, this.attempt, this.sid);
    if (intent.kind === 'message') {
      currentExpertAttempt(this.store.view(), this.attempt, this.sid, this.ctx.agent.parentId!);
      signal?.throwIfAborted();
      return execute(...args);
    }
    if (this.jobFailure) throw this.jobFailure;
    await this.reconcile();
    if (intent.kind === 'host') {
      const result = await execute(...args);
      await this.reconcile();
      return result;
    }
    if (intent.kind === 'read') return this.executeRead(name, cwd, execute, args, intent.paths);
    if (intent.kind === 'skill') return this.executeSkillRead(cwd, execute, args, intent.path);
    assertWorkNotCancelled(this.store.view(), this.attempt);
    const active = () => {
      const current = planExecution(this.store.view(), this.attempt.id).active;
      return current?.attemptId === this.attempt.attemptId && current.sid === this.sid;
    };
    let result: AgentToolResult;
    try { result = await this.executeWrite(opaque ? undefined : name, cwd, execute, args, intent.paths, editMode); }
    catch (error) {
      if (!active()) throw error;
      const events = saveCollaboration(this.store, this.attempt, call, error);
      if (!events.length) throw error;
      const rejected = { content: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }],
        details: {}, isError: true };
      return attachCollaboration(rejected, call, events);
    }
    const audit = (result.details as { workspaceOperation?: OperationResult } | undefined)?.workspaceOperation;
    return audit?.status !== 'pending' && active() ? attachCollaboration(result, call, saveCollaboration(this.store, this.attempt, call)) : result;
  }

  async executeDelegated(outerCall: string, name: string, cwd: string, execute: Parameters<ToolGate>[2],
    args: Parameters<ToolGate>[3], editMode?: Parameters<ToolGate>[4], opaque = false) {
    if (projectTools.includes(name)) throw new Error('Nested native tools do not inherit access to project tools.');
    const [call, raw, signal] = args;
    const input = raw as Record<string, unknown>;
    const intent = await nativeIntent(name, input, cwd, editMode, opaque);
    const writing = intent.kind === 'write';
    const window = { callId: outerCall, sid: this.sid };
    assertDelegatedOperation(this.store, this.attempt, outerCall, writing);
    if (intent.kind === 'read') return this.executeRead(name, cwd, execute, args, intent.paths, window);
    if (intent.kind === 'skill') return this.executeSkillRead(cwd, execute, args, intent.path, outerCall);
    await this.health(cwd);
    if (intent.kind === 'write') {
      await assertWriteObservation(this.store, this.workspace, this.attempt, opaque ? undefined : name, input, intent.paths, editMode, window);
    }
    assertDelegatedOperation(this.store, this.attempt, outerCall, writing);
    signal?.throwIfAborted();
    if (writing && call !== outerCall) this.jobs?.bindNestedCall(outerCall, call);
    const result = await execute(...args);
    if (this.jobs && !opaque) {
      const ids = reportedNativeJobs(name, result);
      if (ids?.length) {
        this.jobs.reportNestedJobs(outerCall, ids);
        if (this.held.has(outerCall)) {
          const job = this.jobs.operationEvidence(outerCall, { ids: [] });
          await endOperation(this.store, this.workspace, this.attempt, outerCall, false, true, job);
          this.queueJobCheck();
        }
      }
    }
    await this.health(cwd);
    return result;
  }

  private async executeSkillRead(cwd: string, execute: Parameters<ToolGate>[2], args: Parameters<ToolGate>[3],
    path: string, outerCall?: string) {
    // Host skill instructions are not workspace observations, but their native
    // execution still belongs to the current expert or delegated operation.
    const requireActive = () => outerCall === undefined ? requireActiveAttempt(this.store.view(), this.attempt, this.sid)
      : assertDelegatedOperation(this.store, this.attempt, outerCall);
    await this.health(cwd);
    requireActive();
    const [call, , signal, onUpdate, context] = args;
    signal?.throwIfAborted();
    const result = await withNativeSkillRead(path, () => execute(call, { path }, signal, onUpdate, context));
    requireActive();
    return result;
  }

  private async executeRead(name: string, cwd: string, execute: Parameters<ToolGate>[2], args: Parameters<ToolGate>[3],
    paths: string[] | null, window?: { callId: string; sid: string }) {
    const [call, raw, signal] = args;
    const before = await this.health(cwd);
    const observation = await beginReadObservation(this.store, this.workspace, this.attempt, call, name,
      raw as Record<string, unknown>, paths, window);
    if (window) assertDelegatedOperation(this.store, this.attempt, window.callId);
    else requireActiveAttempt(this.store.view(), this.attempt, this.sid);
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
    if (!await stable()) return flagged(result, prompt('events/native-call-unverified-read'));
    try {
      await recordReadObservation(this.store, this.workspace, this.attempt, observation, result);
    } catch (error) {
      if (error instanceof WorkspaceError && error.code === 'WORKSPACE_IO_FAULT') throw error;
      return flagged(result, String(error));
    }
    return result;
  }

  private async executeWrite(name: string | undefined, cwd: string, execute: Parameters<ToolGate>[2],
    args: Parameters<ToolGate>[3], paths: string[] | null, editMode?: Parameters<ToolGate>[4]) {
    const [call, raw, signal] = args;
    const attempt = this.attempt;
    if (!paths && !this.jobs) throw new Error('The native job manager is unavailable; cannot start an untracked operation.');
    this.busy++;
    try {
      await this.health(cwd);
      await beginOperation(this.store, this.workspace, attempt, call, paths, signal);
      let result: AgentToolResult | undefined;
      let jobMark: number | undefined;
      let invoked = false;
      let held = false;
      let report: OperationResult | undefined;
      let auditError: unknown;
      let healthError: unknown;
      try {
        await this.health(cwd);
        await assertWriteObservation(this.store, this.workspace, attempt, name, raw as Record<string, unknown>, paths, editMode);
        if (!paths) jobMark = this.jobs?.mark();
        const board = this.store.view();
        assertWorkNotCancelled(board, requireActiveAttempt(board, attempt, this.sid, true));
        signal?.throwIfAborted();
        invoked = true;
        result = await execute(...args);
        try { await this.health(cwd); } catch (error) { healthError = error; }
      } finally {
        const info = name === 'bash' ? result?.details as BashToolDetails | undefined : undefined;
        const success = !!result && !result.isError && !signal?.aborted && !info?.exitCode && !info?.timedOut && !healthError;
        const job: OperationJob | undefined = jobMark === undefined ? undefined : this.track(name, call, jobMark, result, success);
        const completed = job && operationJobResult(job);
        held = !!job && completed === undefined;
        try {
          report = await endOperation(this.store, this.workspace, attempt, call, completed ?? success, held, job);
          if (invoked && !held && report.status === 'pending') {
            report = await awaitOperationAttribution(this.store, attempt, call, signal);
          }
        } catch (error) { auditError = error; }
        finally { if (!held) this.jobs?.finishOperation(call); }
      }
      if (healthError) throw healthError;
      if (auditError instanceof WorkspaceError && auditError.code === 'WORKSPACE_IO_FAULT') throw auditError;
      if (!result) throw new Error('Native operation ended without a verified result.');
      if (!report || auditError) return flagged(result, prompt('events/native-call-unsettled', { error: String(auditError) }), report);
      if (report.status === 'pending') {
        return flagged(result, prompt(held ? 'events/native-call-held' : 'events/native-call-pending'), report, !held);
      }
      if (report.status === 'failed') {
        return flagged(result, prompt('events/native-call-failed'), report);
      }
      return report.status === 'unknown' || report.anomalies.length
        ? flagged(result, prompt('events/native-call-unresolved'), report)
        : result;
    } finally { this.busy--; }
  }

  async drained() {
    do {
      if (this.jobFailure) throw this.jobFailure;
      await this.reconcile();
    } while (this.jobChanged && this.held.size);
    if (this.busy || this.held.size) {
      throw new Error(prompt('events/native-call-writers'));
    }
    await flushOperations(this.store, this.workspace, this.attempt);
    assertAttemptDrained(this.store, this.attempt);
  }

  async shutdown(parking = false) {
    this.ending = true;
    try {
      const execution = planExecution(this.store.view(), this.attempt.id);
      if (execution.active?.attemptId === this.attempt.attemptId) {
        try {
          await this.drained();
          await this.health(this.ctx.cwd);
          if (!parking) this.store.mutate(board => { closeAttempt(board, this.attempt, 'missing-handoff'); });
        } catch (error) {
          // Startup tools are revoked at shutdown entry. Hand the still-live
          // ledger duty to the supervisor without declaring its writers gone.
          if (!this.notifyDeparture) throw error;
          await this.notifyDeparture();
        }
      }
    } finally {
      this.stopWatchingJobs();
      this.jobs?.close();
    }
  }
}

function attachCollaboration(result: AgentToolResult, callId: string, events: ChangeNotice[]) {
  if (!events.length) return result;
  const notices = { callId, events };
  return { ...result, content: [...result.content, { type: 'text' as const, text: JSON.stringify({ conductorCollaboration: notices }) }],
    details: { ...(result.details && typeof result.details === 'object' ? result.details : {}), conductorCollaboration: notices } };
}

function flagged(result: AgentToolResult, message: string, operation?: OperationResult, failed = true): AgentToolResult {
  return { ...result, content: [...result.content, { type: 'text', text: message }],
    details: operation ? { ...(result.details && typeof result.details === 'object' ? result.details : {}), workspaceOperation: operation }
      : result.details, isError: failed || result.isError };
}

interface HandoffReport {
  outcome: 'blocked';
  summary: string;
  evidence: string[];
}

export function applyExpertReport(store: WorkspaceStore, intent: WorkspaceIntent, attempt: SharedAssignment, report: HandoffReport) {
  return store.applyHandoff(intent, report, (board, db) => {
    const claim = requireActiveAttempt(board, attempt, intent.actorSid, true);
    assertAttemptDrainedTransaction(board, db, claim);
    closeAttempt(board, claim, report.outcome, report.summary, report.evidence);
    return { attemptId: claim.attemptId, opKey: intent.opKey, outcome: 'blocked', disposition: 'blocked',
      goalRevision: claim.goalRevision, conditionRevisions: claim.conditionRevisions };
  });
}

function handoffReceipt(store: WorkspaceStore, receipt: WorkspaceReceipt) {
  const result = workspaceReceiptDetails(store, receipt);
  return response({ ...result, state: receipt.state, attemptId: receipt.attemptId, opKey: receipt.opKey });
}

export function registerHandoff(pi: ExtensionAPI, expert: () => SharedExpert) {
  const z = pi.zod;
  const parameters = z.object({ summary: z.string(), paths: z.array(z.string()).optional(), changeIds: z.array(z.string()).optional(),
    opKey: z.string().optional(), batchId: z.string().optional(), outcome: z.enum(['ready', 'submit', 'blocked']),
    evidence: z.array(z.string()).optional() }).strict();
  pi.registerTool({
    name: 'handoff', label: prompt('tools/handoff-label'), loadMode: 'essential', approval: 'write', strict: false, parameters,
    description: prompt('tools/handoff'),
    ...toolDisplay('handoff'),
    async execute(call, input, signal, _update, ctx) {
      const { opKey = call, outcome, summary, evidence = [], paths, changeIds, batchId } = parameters.parse(input);
      const payload = { outcome, summary, evidence, paths, changeIds, batchId };
      const session = expert();
      const { store, workspace, attempt } = session;
      const board = store.view();
      const { actorSid } = session.identity(ctx, board);
      const ws = board.workspace!;
      const actor = { actorSid, goalId: ws.goalId, runEpoch: attempt.runEpoch };
      const replay = async () => {
        const previous = store.receipt(actor, attempt.attemptId, opKey);
        if (!previous) return;
        assertReceiptPayload(previous, payload);
        assertHandoffReceiptScope(attempt, previous);
        return handoffReceipt(store, await resumePublicationSync(store, workspace, previous));
      };
      const previous = await replay();
      if (previous) return previous;
      const execution = planExecution(board, attempt.id);
      if (board.closed || execution.active?.attemptId !== attempt.attemptId) {
        throw new Error('The workspace attempt is closed; only an existing receipt may be replayed.');
      }
      if (!summary.trim() || (outcome !== 'blocked' && !evidence.some(text => text.trim())) ||
          (paths !== undefined && changeIds !== undefined) ||
          (outcome === 'blocked' && (paths !== undefined || changeIds !== undefined || batchId !== undefined))) {
        throw new Error(guidance.handoffInput);
      }
      try {
        const current = store.view();
        const claim = requireActiveAttempt(current, attempt, actorSid, outcome !== 'blocked');
        if (outcome !== 'blocked') assertWorkNotCancelled(current, claim);
        await session.drained();
        await session.health(ctx.cwd);
        signal?.throwIfAborted();
      } catch (error) {
        // A matching intent may have become durable while this caller was draining.
        const concurrent = await replay();
        if (concurrent) return concurrent;
        throw error;
      }
      const intent: WorkspaceIntent = { ...actor, attemptId: attempt.attemptId, opKey, kind: outcome === 'blocked' ? 'handoff' : 'contribution',
        expectedRevision: store.view().workspace!.goalRev, authRev: attempt.authRev, mountGeneration: attempt.generation, rootIdentity: attempt.rootIdentity };
      if (outcome === 'blocked') {
        return handoffReceipt(store, applyExpertReport(store, intent, attempt, { outcome, summary, evidence }));
      }
      return handoffReceipt(store, await publishContribution(store, workspace, attempt, intent, { outcome, summary, evidence, paths, changeIds, batchId }, signal));
    },
  });
}