import { threadId } from 'node:worker_threads';
import type { Database } from 'bun:sqlite';
import type { AgentToolResult } from '@oh-my-pi/pi-agent-core';
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import type { BashToolDetails } from '@oh-my-pi/pi-coding-agent/tools/details/bash';
import { recordGroupRun, settleGroupReview } from './agreements.ts';
import { directoryIdentity } from './baseline-git.ts';
import { saveCollaboration, toolInbox, type ChangeNotice } from './collaboration.ts';
import { assertAttemptDrained, assertAttemptDrainedTransaction, assertSelectionTransaction, assertSelectionCurrent, awaitOperationAttribution,
  beginOperation, endOperation, flushOperations, selectContribution, type OperationResult } from './contributions.ts';
import type { OperationJob } from './checkpoints.ts';
import { response } from './dispatch.ts';
import { freezeReviewSnapshot, recordFreezeReviewCheck, settleFreezeReview } from './freeze.ts';
import type { Board } from './model.ts';
import { assertWriteObservation, beginReadObservation, recordReadObservation } from './observations.ts';
import { closeAttempt, planTicket, requireActiveAttempt, type SharedAssignment } from './plan.ts';
import { publishContribution } from './publication.ts';
import type { ToolGate } from './shared-boundary.ts';
import { reconcileBashJobs, type NativeJobAudit } from './shared-jobs.ts';
import { nativeIntent, workspaceTools, workspaceWriteTools } from './shared-policy.ts';
import { assertHealthyView } from './shared-provider.ts';
import { workspaceReceiptDetails } from './shared-receipt.ts';
import { pinnedReviewContext, runPinnedCheck } from './shared-review.ts';
import { SubmissionCheckError, submissionCheckDefinition } from './submission-check.ts';
import { workspaceBackend, WorkspaceError, type Workspace } from './workspace.ts';
import type { WorkspaceIntent, WorkspaceReceipt, WorkspaceStore } from './workspace-store.ts';

const localTools = ['team_todo', 'wait', 'yield'];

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
    if (ctx.agent.kind !== 'sub' || ctx.agent.id !== attempt.member || ctx.agent.name !== attempt.role.toLowerCase() || ctx.agent.depth !== 2 ||
        ctx.agent.parentId !== this.ctx.agent.parentId || ctx.cwd !== attempt.cwd || actorSid !== this.sid ||
        board.workspace?.runEpoch !== attempt.runEpoch) {
      throw new Error('Expert session does not match the bound workspace identity.');
    }
    const ticket = planTicket(board, attempt.id);
    if (ticket.active?.attemptId === attempt.attemptId) {
      if (board.closed || board.workspace.coordinator?.session !== attempt.parentSid) {
        throw new Error('The workspace duty no longer belongs to the current coordinator.');
      }
      requireActiveAttempt(board, attempt, actorSid);
    }
    else if (!ticket.history.some(a => a.attemptId === attempt.attemptId && a.sid === actorSid && a.runEpoch === attempt.runEpoch)) {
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
    const board = this.store.view();
    if (board.workspace?.phase !== 'P1' || this.attempt.review || (!workspaceTools.includes(name) && name !== 'wait')) {
      return this.executeBound(board, name, cwd, execute, args, editMode);
    }
    const active = () => this.store.view().tickets.some(ticket => ticket.active?.attemptId === this.attempt.attemptId && ticket.active.sid === this.sid);
    const save = Object.hasOwn(workspaceWriteTools, name) ||
      name === 'write' && !String((args[1] as Record<string, unknown>).path).startsWith('agent://');
    const callId = args[0];
    let result: AgentToolResult;
    try { result = await this.executeBound(board, name, cwd, execute, args, editMode); }
    catch (error) {
      if (!save || !active()) throw error;
      const events = saveCollaboration(this.store, this.attempt, callId, error);
      if (!events.length) throw error;
      const rejected = { content: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }],
        details: {}, isError: true };
      return attachCollaboration(rejected, callId, events, toolInbox(this.store, this.attempt, callId));
    }
    if (!active()) return result;
    const audit = (result.details as { workspaceOperation?: OperationResult } | undefined)?.workspaceOperation;
    const attributedSave = save && audit?.status !== 'pending';
    const events = attributedSave ? saveCollaboration(this.store, this.attempt, callId) : [];
    return attachCollaboration(result, callId, events, toolInbox(this.store, this.attempt, attributedSave ? callId : undefined));
  }

  private async executeBound(board: Board, name: string, cwd: string, execute: Parameters<ToolGate>[2],
    args: Parameters<ToolGate>[3], editMode?: Parameters<ToolGate>[4]) {
    const [call, raw, signal] = args;
    const input = raw as Record<string, unknown>;
    const p1 = board.workspace?.phase === 'P1';
    this.identity(this.ctx, board);
    if (name === 'board' || name === 'handoff') return execute(...args);
    if (this.jobFailure) throw this.jobFailure;
    await this.reconcile();
    if (localTools.includes(name)) return execute(...args);
    const ticket = planTicket(board, this.attempt.id);
    requireActiveAttempt(board, this.attempt, this.sid);
    if (p1 && (name === 'group' || name === 'review_check')) {
      if (name === 'review_check' && !this.attempt.review) throw new Error('Only a pinned reviewer can run this check.');
      if (name === 'group' && this.attempt.review) await this.health(cwd);
      return execute(...args);
    }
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
      if (this.attempt.review) {
        signal?.throwIfAborted();
        const result = await execute(...args);
        await this.health(cwd);
        return result;
      }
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
      let invoked = false;
      let held = false;
      let report: OperationResult | undefined;
      let auditError: unknown;
      let healthError: unknown;
      try {
        await this.health(cwd);
        await assertWriteObservation(this.store, this.workspace, attempt, name, input, intent.paths, editMode);
        requireActiveAttempt(this.store.view(), attempt, this.sid, true);
        signal?.throwIfAborted();
        if (name === 'bash') jobMark = this.jobs!.mark();
        invoked = true;
        result = await execute(...args);
        try { await this.health(cwd); } catch (error) { healthError = error; }
      } finally {
        const info = name === 'bash' ? result?.details as BashToolDetails | undefined : undefined;
        const success = !!result && !result.isError && !signal?.aborted && !info?.exitCode && !info?.timedOut && !healthError;
        const job: OperationJob | undefined = jobMark === undefined ? undefined : this.track(call, jobMark, result, success);
        held = !!job;
        try {
          report = await endOperation(this.store, this.workspace, attempt, call, success, held, job);
          if (p1 && invoked && !held && report.status === 'pending') {
            report = await awaitOperationAttribution(this.store, attempt, call, signal);
          }
        } catch (error) { auditError = error; }
      }
      if (healthError) throw healthError;
      if (auditError instanceof WorkspaceError && auditError.code === 'WORKSPACE_IO_FAULT') throw auditError;
      if (!result) throw new Error('Native operation ended without a verified result.');
      if (!report || auditError) return flagged(result, `Native output is retained, but workspace audit did not settle: ${String(auditError)}`, report);
      if (p1 && report.status === 'pending') {
        return flagged(result, held
          ? 'The native job still awaits durable attribution. Wait for its terminal result before relying on its changes.'
          : 'The native call already ran, but its changes are not yet durably attributed. Wait for the workspace audit; do not repeat the call.',
        report, !held);
      }
      if (p1 && report.status === 'failed') {
        return flagged(result, 'The workspace recorded a failed operation. Its changes are not successful save evidence.', report);
      }
      return report.status === 'unknown' || report.anomalies.length
        ? flagged(result, 'The native result has unresolved or out-of-scope workspace changes; it is not eligible for submission.', report)
        : result;
    } finally { this.busy--; }
  }

  async reviewCheck(name: string, ctx: ExtensionContext, signal?: AbortSignal) {
    const { attempt, store } = this;
    const board = store.view();
    this.identity(ctx, board);
    if (!attempt.review || board.workspace?.phase !== 'P1' || board.paused) {
      throw new Error('A live, unpaused pinned review is required.');
    }
    requireActiveAttempt(board, attempt, this.sid);
    const { snapshotId, tree } = attempt.review;
    const definition = submissionCheckDefinition(name);
    const freeze = freezeReviewSnapshot(store, snapshotId);
    const pin = pinnedReviewContext(board, snapshotId);
    if (!definition || (freeze ? freeze.tree !== tree : pin?.mainRev !== tree || board.workspace.head !== tree) ||
      !pin?.checks.some(check => check.check === name && check.digest === definition.digest)) {
      throw new Error('This check does not match the current pinned review configuration.');
    }
    this.busy++;
    try {
      const before = await this.health(ctx.cwd);
      const result = await runPinnedCheck(definition.argv, ctx.cwd, signal);
      const after = await this.health(ctx.cwd);
      if (after.instance !== before.instance || after.view.seq !== before.view.seq) throw new Error('The pinned check input changed.');
      const observed = `exit:${result.exitCode}`;
      const proof = store.mutate((current, db) => {
        const active = requireActiveAttempt(current, attempt, this.sid);
        if (active.review!.snapshotId.startsWith('freeze-')) {
          return recordFreezeReviewCheck(current, active, { check: name, action: name, exitCode: result.exitCode, cwdIdentity: active.rootIdentity! });
        }
        const evidenceRef = `check:${crypto.randomUUID()}`;
        recordGroupRun(current, db, active, { tree: active.review!.tree, rootIdentity: active.rootIdentity!,
          command: name, exitCode: result.exitCode, evidenceRef, output: result.output });
        return { evidenceRef, snapshotId, tree };
      });
      return response({ ...proof, check: name, observed, ...result });
    } finally { this.busy--; }
  }

  async drained() {
    if (this.jobFailure) throw this.jobFailure;
    await this.reconcile();
    if (this.busy || this.held.size) {
      throw new Error('Workspace writers or jobs are still in flight. Wait for their verified terminal results.');
    }
    if (!this.attempt.review) {
      await flushOperations(this.store, this.workspace, this.attempt);
      assertAttemptDrained(this.store, this.attempt);
    }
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

function attachCollaboration(result: AgentToolResult, callId: string, events: ChangeNotice[], inbox: ChangeNotice[]) {
  if (!events.length && !inbox.length) return result;
  const notices = { callId, events, inbox };
  return { ...result, content: [...result.content, { type: 'text' as const, text: JSON.stringify({ conductorCollaboration: notices }) }],
    details: { ...(result.details && typeof result.details === 'object' ? result.details : {}), conductorCollaboration: notices } };
}

function flagged(result: AgentToolResult, message: string, operation?: OperationResult, failed = true): AgentToolResult {
  return { ...result, content: [...result.content, { type: 'text', text: message }],
    details: operation ? { ...(result.details && typeof result.details === 'object' ? result.details : {}), workspaceOperation: operation }
      : result.details, isError: failed || result.isError };
}

interface HandoffReport {
  outcome: 'submit' | 'blocked';
  summary: string;
  evidence: string[];
}

export function applyExpertReport(store: WorkspaceStore, intent: WorkspaceIntent, attempt: SharedAssignment, report: HandoffReport, payload: unknown = report) {
  return store.applyHandoff(intent, payload, (board, db) => {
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

function handoffReceipt(store: WorkspaceStore, receipt: WorkspaceReceipt, p1: boolean) {
  const result = workspaceReceiptDetails(store, receipt);
  if (!p1 && receipt.state === 'aborted' && result.code === 'CHECK_FAILED') {
    throw Object.assign(new Error(String(result.reason)), { code: result.code });
  }
  return response({ ...result, state: receipt.state, attemptId: receipt.attemptId, opKey: receipt.opKey });
}

export function registerReviewCheck(pi: ExtensionAPI, expert: () => SharedExpert) {
  const parameters = pi.zod.object({ check: pi.zod.string() }).strict();
  pi.registerTool<typeof parameters>({
    name: 'review_check', label: 'Run a pinned review check', loadMode: 'essential', approval: 'exec', parameters,
    description: 'Run a launcher-configured check by name in the assigned immutable review root. Report the returned evidenceRef and observed exit status through handoff.',
    execute(_call, { check }, signal, _update, ctx) { return expert().reviewCheck(check, ctx, signal); },
  });
}

export function registerHandoff(pi: ExtensionAPI, expert: () => SharedExpert, p1Enabled = false) {
  const z = pi.zod;
  const fields = { summary: z.string(), paths: z.array(z.string()).optional(), changeIds: z.array(z.string()).optional(),
    opKey: z.string().optional() };
  const p0Parameters = z.object({ ...fields, outcome: z.enum(['ready', 'submit', 'blocked']), evidence: z.array(z.string()) }).strict();
  const p1Parameters = z.object({ ...fields, outcome: z.enum(['ready', 'submit', 'blocked', 'pass', 'reject']),
    evidence: z.array(z.string()).optional(), outputs: z.array(z.string()).optional(),
    results: z.array(z.object({ criterion: z.string(), expected: z.string(), observed: z.string(), evidence: z.array(z.string()),
      producerTicketIds: z.array(z.string()).optional(), verdict: z.enum(['pass', 'reject']).optional() }).strict()).optional() }).strict();
  const parameters: typeof p1Parameters = p1Enabled ? p1Parameters : p0Parameters as typeof p1Parameters;
  pi.registerTool<typeof parameters>({
    name: 'handoff', label: 'Seal a workspace duty', loadMode: 'essential', approval: 'write', parameters,
    description: p1Enabled ? 'Production: ready publishes selected eligible changes without closing the duty; submit publishes and seals when no own drafts remain. Name any outputs actually delivered. Inspection: submit evidence, or report blocked. Pinned review: use pass, reject, or blocked and results bound to review_check evidence. Repeat the same opKey and payload to read the original receipt without writing again.'
      : 'Use ready to preview selected changes without closing your duty, submit to finish when no unresolved drafts of yours remain, or blocked to report a blocker. Ticket submission checks run on the selected snapshot and cannot be supplied or overridden here. Repeating the same opKey and payload only reads its original result. A preview is not a publication.',
    async execute(call, { opKey = call, ...payload }, signal, _update, ctx) {
      const session = expert();
      const { store, workspace, attempt } = session;
      const board = store.view();
      const { actorSid } = session.identity(ctx, board);
      const ws = board.workspace!;
      const actor = { actorSid, goalId: ws.goalId, runEpoch: attempt.runEpoch };
      const p1 = ws.phase === 'P1';
      const normalized = JSON.parse(JSON.stringify(payload));
      const replay = () => {
        const previous = store.receipt(actor, attempt.attemptId, opKey);
        if (!previous) return;
        if (!Bun.deepEquals(previous.payload, normalized)) throw new Error('KEY_REUSED: operation key has different content.');
        return handoffReceipt(store, previous, p1);
      };
      const previous = replay();
      if (previous) return previous;
      const ticket = planTicket(board, attempt.id);
      if (board.closed || ticket.active?.attemptId !== attempt.attemptId) {
        throw new Error('The workspace attempt is closed; only an existing receipt may be replayed.');
      }
      const { outcome, summary, evidence = [], outputs, paths, changeIds, results } = payload;
      const produces = (outcome === 'ready' || outcome === 'submit') && ticket.access === 'produce';
      const review = p1 && attempt.review;
      const verdict = outcome === 'pass' || outcome === 'reject' || outcome === 'blocked';
      if (!summary.trim() || (review ? !verdict : outcome === 'pass' || outcome === 'reject' ||
          (outcome !== 'blocked' && !evidence.some(text => text.trim()))) ||
          (outcome === 'ready' && !produces) || (!produces && (paths !== undefined || changeIds !== undefined || outputs !== undefined)) ||
          (!review && results !== undefined)) throw new Error('Provide a valid summary, evidence, and selection for this duty.');
      try {
        requireActiveAttempt(board, attempt, actorSid, produces);
        await session.drained();
        await session.health(ctx.cwd);
        signal?.throwIfAborted();
      } catch (error) {
        // A matching intent may have become durable while this caller was draining.
        const concurrent = p1 && replay();
        if (concurrent) return concurrent;
        throw error;
      }
      const intent: WorkspaceIntent = { ...actor, attemptId: attempt.attemptId, opKey, kind: produces ? 'contribution' : 'handoff',
        expectedRevision: store.view().workspace!.goalRev, authRev: attempt.authRev, mountGeneration: attempt.generation, rootIdentity: attempt.rootIdentity };
      if (review && verdict) {
        const report = { outcome, summary, results: results ?? [] };
        const baseline = store.baseline();
        const receipt = store.applyHandoff(intent, normalized, (state, db) => {
          if (review.snapshotId.startsWith('freeze-')) {
            const result = settleFreezeReview(state, attempt, report, db, baseline);
            return { ...result, reviewState: result.state };
          }
          const result = settleGroupReview(state, db, attempt, report);
          return { ...result, verdict: result.state };
        });
        return handoffReceipt(store, receipt, p1);
      }
      if (!produces) {
        const receipt = applyExpertReport(store, intent, attempt, { outcome: outcome === 'blocked' ? 'blocked' : 'submit', summary, evidence }, normalized);
        return handoffReceipt(store, receipt, p1);
      }
      if (p1 && (outcome === 'ready' || outcome === 'submit')) {
        return handoffReceipt(store, await publishContribution(store, workspace, attempt, intent, { outcome, summary, evidence, paths, changeIds, outputs }, signal), true);
      }
      const opened = store.beginIntent(intent, normalized);
      if (!opened.created) return handoffReceipt(store, opened.receipt, p1);
      try {
        const selection = await selectContribution(store, workspace, attempt, payload.paths, { changeIds: payload.changeIds, signal });
        assertSelectionCurrent(store, attempt, selection);
        await session.health(ctx.cwd);
        signal?.throwIfAborted();
        const unresolvedOwn = selection.remaining.filter(change => change.attemptId === attempt.attemptId && change.status !== 'generated')
          .map(change => change.id);
        const preview = outcome === 'ready' || unresolvedOwn.length > 0;
        const result = { attemptId: attempt.attemptId, opKey, threadId, selection, outcome, unresolvedOwn,
          disposition: preview ? 'preview' : 'sealed' };
        const publish = (state: Board, db: Database) => {
          assertSelectionTransaction(state, db, attempt, selection);
          requireActiveAttempt(state, attempt, actorSid, true);
          if (!preview) closeAttempt(state, attempt, 'submit', summary, evidence);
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