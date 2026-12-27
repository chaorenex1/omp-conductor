import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from '@oh-my-pi/pi-coding-agent';
import * as zod from '@oh-my-pi/omptype/zod';
import { git } from '../src/baseline/baseline-git.ts';
import { prepareBaseline, type Baseline } from '../src/baseline/baseline.ts';
import { beginOperation, endOperation } from '../src/collaboration/contributions.ts';
import type { Board } from '../src/planning/model.ts';
import { beginNativeAttempt, bindAttempt, closeAttempt, createPlanGroup, executions, planExecution, startAttempt,
  type SharedAssignment,
} from '../src/planning/plan.ts';
import { openWorkspaceStore, type WorkspaceLease, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { registerPlanTools } from '../src/tools/plan-tools.ts';
import { fragmentHistory, ledger, recoverGroup } from '../src/workspace/checkpoints.ts';
import { mountWorkspace } from '../src/workspace/workspace.ts';

const live = test.skipIf(process.platform !== 'win32' || process.env.OMP_CONDUCTOR_LIVE !== '1');
const original = 'heading\nfirst\nmiddle\nlast\n';
const aDraft = 'heading\nfirst draft\nmiddle\nlast\n';
const lead = 'lead-sid';
const parentMember = 'Lead';
const groupId = 'workers';

type Tool = ToolDefinition<zod.ZodLikeSchema<unknown>>;
type RecordCall = (name: string, call: string, input: object, sid?: string) => Promise<unknown>;

function recordTools(store: WorkspaceStore): RecordCall {
  const tools = new Map<string, Tool>();
  const pi = { zod, registerTool(tool: Tool) { tools.set(tool.name, tool); } } as unknown as ExtensionAPI;
  function authorize(ctx: ExtensionContext, board: Board) {
    const actorSid = ctx.sessionManager.getSessionId();
    const attempt = executions(board).find(row => row.active?.sid === actorSid)?.active as SharedAssignment | undefined;
    return { actorSid, attempt };
  }
  registerPlanTools(pi, {
    store: () => store,
    authorize: (ctx, _access, board) => authorize(ctx, board),
    authorizeTodo: authorize,
  })();
  return async (name: string, call: string, input: object, sid = lead) => {
    const ctx = { agent: { kind: 'sub', depth: 1 }, sessionManager: { getSessionId: () => sid } } as unknown as ExtensionContext;
    const result = await tools.get(name)!.execute(call, input, undefined, undefined, ctx);
    return result.details;
  };
}

async function fixture(run: (context: {
  root: string; store: WorkspaceStore; lease: WorkspaceLease; baseline: Baseline; call: RecordCall;
}) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), 'conductor-record-drafts-'));
  let store: WorkspaceStore | undefined;
  try {
    git(root, ['init', '-b', 'fixture']).check();
    writeFileSync(join(root, 'page.txt'), original);
    git(root, ['add', '--', 'page.txt']).check();
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'fixture']).check();
    const baseline = prepareBaseline(root);
    store = openWorkspaceStore(root, 'local');
    store.start('Produce a page');
    const lease = store.claimCoordinator(lead);
    store.setBaseline(baseline, lease);
    store.mutate(board => {
      board.workspace!.coordinatorMember = parentMember;
      createPlanGroup(board, groupId, { memberNames: ['Author', 'Editor'] });
    }, lease);
    await run({ root, store, lease, baseline, call: recordTools(store) });
  } finally {
    store?.close();
    rmSync(root, { recursive: true, force: true });
  }
}

const ticketResult = zod.object({ ticket: zod.object({ id: zod.string(), recordRev: zod.number() }) });

test('ticket edits and cancellation cannot reassign or revoke a native execution', async () => {
  await fixture(async ({ store, lease, call }) => {
    const attempt = store.mutate(board => beginNativeAttempt(board, {
      callId: 'native-call', spawnKey: 'native-spawn', name: 'Author', role: 'task', parentMember, parentSid: lease.session,
    }), lease);
    const before = store.view();
    const spec = { name: 'Record', title: 'Document the work', brief: 'Written after dispatch', assignee: 'Author', groupId,
      depends: ['not-yet-done'], executionIds: [attempt.id] };
    const create = { action: 'create', spec };
    const accepted = await call('ticket', 'record', create);
    const { ticket } = ticketResult.parse(accepted);
    expect(await call('ticket', 'record', create)).toEqual(accepted);
    expect(await call('ticket', 'record', { action: 'create', spec: { ...spec, title: 'Different request' } }))
      .toMatchObject({ state: 'blocked', code: 'KEY_REUSED' });
    const revise = { action: 'revise', id: ticket.id, expectedRecordRev: ticket.recordRev, spec: { assignee: 'Editor' } };
    await expect(call('ticket', 'expert-edit', revise, 'author-sid')).rejects.toThrow(/only the current coordinator/i);
    expect(await call('ticket', 'reassign', revise)).toMatchObject({ ticket: { assignee: 'Editor', recordRev: 2 } });
    expect(await call('ticket', 'stale-revise', revise)).toMatchObject({ state: 'blocked', message: expect.stringContaining('current recordRev is 2') });
    expect(await call('ticket', 'complete', { action: 'status', id: ticket.id, expectedRecordRev: 2, status: 'completed' }))
      .toMatchObject({ ticket: { recordStatus: 'completed', recordRev: 3 } });
    expect(await call('ticket', 'cancel', { action: 'cancel', id: ticket.id, expectedRecordRev: 3 }))
      .toMatchObject({ ticket: { recordStatus: 'cancelled', recordRev: 4 } });
    const state = store.view();
    expect(state.tickets).toEqual([{
      id: ticket.id, name: 'Record', title: 'Document the work', brief: 'Written after dispatch', assignee: 'Editor', groupId,
      depends: ['not-yet-done'], executionIds: [attempt.id], recordStatus: 'cancelled', recordRev: 4, recordBy: parentMember,
    }]);
    expect(state.workspace).toEqual(before.workspace);
    expect(state.groups).toEqual(before.groups);
    expect(planExecution(state, attempt.id)).toEqual(planExecution(before, attempt.id));
    expect(await call('board_query', 'record-view', { id: ticket.id })).toMatchObject({
      tickets: [{ id: ticket.id, recordStatus: 'cancelled', assignee: 'Editor' }],
      executions: [{ executionId: attempt.id, status: 'reserved', active: { attemptId: attempt.attemptId, member: 'Author' } }],
    });
  });
});

test('compact board exposes unresolved required checks and exact historical check evidence without changing state', async () => {
  await fixture(async ({ store, lease, call }) => {
    const checkedTree = '1'.repeat(64);
    const archivedDigest = 'a'.repeat(64);
    const otherDigest = 'b'.repeat(64);
    store.mutate(board => {
      board.goal = 'Long goal; '.repeat(2_400);
      board.requiredChecks = [
        { name: 'review', scope: 'development', definitionDigest: archivedDigest },
        { name: 'review', scope: 'candidate', definitionDigest: otherDigest },
        { name: 'build', scope: 'development', awaitingDefinition: true },
      ];
      const base = board.workspace!.head!;
      board.sealedBatches = [{
        batchId: 'old-batch', historical: true, sourceGroup: groupId, previousRev: base, baseRev: base, treeRef: base,
        paths: [], files: [], fragments: [], attemptIds: ['old-attempt'],
        checks: [{ name: 'review', definitionDigest: archivedDigest, candidateTree: checkedTree, outcome: 'passed' }],
        outcome: 'submit', producerAttemptId: 'old-attempt', ticketId: 'retired-execution', ticketVersion: 2, receiptKey: 'old-submit',
      }];
    }, lease);
    const before = store.view();
    expect(await call('board', 'checks-preview', {})).toMatchObject({ requiredChecks: [
      { name: 'review', scope: 'development', status: 'historical_evidence_only' },
      { name: 'review', scope: 'candidate', status: 'missing_evidence' },
      { name: 'build', scope: 'development', status: 'missing_definition' },
    ] });
    expect(await call('board_query', 'checks-detail', { detailPath: ['requiredChecks'] })).toMatchObject({ value: [
      { definitionDigest: archivedDigest, status: 'historical_evidence_only',
        evidence: [{ batchId: 'old-batch', candidateTree: checkedTree, historical: true }] },
      { definitionDigest: otherDigest, status: 'missing_evidence', evidence: [] },
      { awaitingDefinition: true, status: 'missing_definition', evidence: [] },
    ] });
    expect(store.view()).toEqual(before);
  });
});

live('ticket cancellation preserves pending drafts and group discard still refuses to lose them', async () => {
  await fixture(async ({ root, store, lease, baseline, call }) => {
    const [a, b] = store.mutate(board => ['Author', 'Editor'].map(name => beginNativeAttempt(board, {
      callId: 'native-call', spawnKey: `spawn-${name}`, name, role: 'task', parentMember, parentSid: lease.session,
    })), lease);
    const workspace = await mountWorkspace(baseline, lease.runEpoch);
    try {
      const { cwd, rootIdentity } = await recoverGroup(store, workspace, groupId);
      const [author, editor] = store.mutate(board => [a!, b!].map(attempt =>
        bindAttempt(board, startAttempt(board, attempt, cwd, rootIdentity), `${attempt.member}-sid`)), lease);
      const path = join(cwd, 'page.txt');
      const authorSid = `${author!.member}-sid`;
      await call('team_todo', 'initialize-author', { op: 'init', list: [{ phase: 'Edit', items: ['Revise the first line'] }] }, authorSid);
      await beginOperation(store, workspace, author!, 'write-a', ['page.txt']);
      writeFileSync(path, aDraft);
      const aSaved = await endOperation(store, workspace, author!, 'write-a', true);
      const bDraft = aDraft.replace('last', 'last improved');
      await beginOperation(store, workspace, editor!, 'write-b', ['page.txt']);
      writeFileSync(path, bDraft);
      const bSaved = await endOperation(store, workspace, editor!, 'write-b', true);
      const { ticket } = ticketResult.parse(await call('ticket', 'record-a', { action: 'create', spec: {
        name: 'Page', title: 'Revise the page', brief: 'Amend first line', executionIds: [author!.id], groupId,
      } }));
      const revision = store.view().workspace!.goalRev;
      await call('ticket', 'cancel-a', { action: 'cancel', id: ticket.id, expectedRecordRev: ticket.recordRev, reason: 'Wrong record' });
      expect(store.view().workspace!.goalRev).toBe(revision);
      expect(planExecution(store.view(), author!.id).active).toMatchObject({ state: 'active', attemptId: author!.attemptId });
      expect(planExecution(store.view(), editor!.id).active).toMatchObject({ state: 'active', attemptId: editor!.attemptId });
      expect(await call('team_todo', 'author-next', { op: 'append', revision: 1, phase: 'Edit', items: ['Review the result'] }, authorSid))
        .toMatchObject({ plan: { executionId: author!.id, attemptId: author!.attemptId, revision: 2 } });
      expect(await call('board_query', 'author-plan', { action: 'plans', id: ticket.id }))
        .toMatchObject({ plans: [{ executionId: author!.id, revision: 2 }] });
      store.mutate(board => {
        closeAttempt(board, author!, 'interrupt', 'Stop before submitting.');
        closeAttempt(board, editor!, 'interrupt', 'Stop before submitting.');
      }, lease);
      const planRev = store.view().groups!.find(group => group.groupId === groupId)!.planRev;
      expect(await call('group', 'discard', { action: 'discard', groupId, planRev, reason: 'No longer needed' }))
        .toMatchObject({ state: 'blocked' });
      expect(ledger(store, groupId, tx => fragmentHistory(tx).map(({ id, attemptId }) => ({ id, attemptId })), lease)).toEqual([
        { id: aSaved.changes[0]!.id, attemptId: author!.attemptId }, { id: bSaved.changes[0]!.id, attemptId: editor!.attemptId },
      ]);
      expect(readFileSync(path, 'utf8')).toBe(bDraft);
      expect(readFileSync(join(root, 'page.txt'), 'utf8')).toBe(original);
    } finally {
      await workspace.close();
    }
  });
}, 10_000);
