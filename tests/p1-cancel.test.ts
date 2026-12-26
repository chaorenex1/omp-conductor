import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from '../src/baseline/baseline-git.ts';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { cancelTicketWithDrafts } from '../src/collaboration/cancel-drafts.ts';
import { fragmentHistory, ledger, recoverGroup } from '../src/workspace/checkpoints.ts';
import { beginOperation, endOperation } from '../src/collaboration/contributions.ts';
import { assertPlanFinishable, bindAttempt, closeAttempt, createPlanGroup, createPlanTicket, planTicket, reservePlan,
  reviseGoalPlan, startAttempt,
} from '../src/planning/plan.ts';
import { mountWorkspace, type Workspace } from '../src/workspace/workspace.ts';
import { openWorkspaceStore } from '../src/storage/workspace-store.ts';

const live = test.skipIf(process.platform !== 'win32' || process.env.OMP_CONDUCTOR_LIVE !== '1');
const original = 'heading\nfirst\nmiddle\nlast\n';
const aDraft = 'heading\nfirst draft\nmiddle\nlast\n';

for (const dependent of [false, true]) live(dependent ? 'a dependent draft blocks cancellation without changing the mounted branch' :
  'cancellation restores only the retiring author and preserves cooperative edits and attribution', async () => {
  const root = mkdtempSync(join(tmpdir(), 'conductor-p1-cancel-'));
  const store = openWorkspaceStore(root, dependent ? 'isolated' : 'local');
  let workspace: Workspace | undefined;
  try {
    git(root, ['init', '-b', 'fixture']).check();
    writeFileSync(join(root, 'page.txt'), original);
    git(root, ['add', '--', 'page.txt']).check();
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'fixture']).check();
    const baseline = prepareBaseline(root);
    store.start('Produce a page');
    const lease = store.claimCoordinator('lead');
    store.setBaseline(baseline, lease);
    const roles = { builder: 'Fixture builder' };
    const [first, second] = store.mutate(board => {
      reviseGoalPlan(board, 0, { text: board.goal, conditions: [{ id: 'FirstLine', text: 'Refine the first line' }] });
      createPlanGroup(board, 'workers', { covers: ['FirstLine'] });
      return ['First', 'Second'].map(task => createPlanTicket(board, { group: 'workers', title: task, taskSummary: task,
        reviewSummary: 'Review', brief: 'Only edit the selected line', role: 'builder', reviewer: '', access: 'produce',
        depends: [], covers: task === 'First' ? ['FirstLine'] : [], criteria: ['Read the line'], resources: ['page.txt'] }, roles));
    }, lease);
    const provider = workspace = await mountWorkspace(baseline, lease.runEpoch);
    const { cwd, rootIdentity } = await recoverGroup(store, provider, 'workers');
    const [a, b] = store.mutate((board, db) => reservePlan(board, db, [first!.id, second!.id], lease.session, roles)
      .map((attempt, i) => bindAttempt(board, startAttempt(board, attempt, cwd, rootIdentity), `worker-${i}`)), lease);
    const path = join(cwd, 'page.txt');
    await beginOperation(store, provider, a!, 'write-a', ['page.txt']);
    writeFileSync(path, aDraft);
    const aResult = await endOperation(store, provider, a!, 'write-a', true);
    const bDraft = dependent ? aDraft.replace('first draft', 'first extended') : aDraft.replace('last', 'last improved');
    await beginOperation(store, provider, b!, 'write-b', ['page.txt']);
    writeFileSync(path, bDraft);
    const bResult = await endOperation(store, provider, b!, 'write-b', true);
    const bFragment = bResult.changes[0]!;
    store.mutate(board => closeAttempt(board, a!, 'blocked', 'Remove my unused draft'), lease);
    const request = { opKey: 'cancel-first', ticketId: first!.id, version: first!.version, reason: 'Change direction' };
    const draftIds = () => ledger(store, 'workers', tx => fragmentHistory(tx).map(fragment => ({ id: fragment.id, author: fragment.attemptId })), lease);
    if (dependent) {
      const refusal = await cancelTicketWithDrafts(store, provider, lease, request).catch(error => error);
      expect(refusal).toMatchObject({ code: 'NEEDS_INPUT', evidence: { changeId: bFragment.id, author: b!.member,
        required: [aResult.changes[0]!.id] } });
      expect(await cancelTicketWithDrafts(store, undefined, lease, request).catch(error => error))
        .toMatchObject({ code: 'NEEDS_INPUT', evidence: refusal.evidence });
      expect(readFileSync(path, 'utf8')).toBe(bDraft);
      expect(planTicket(store.view(), first!.id).status).toBe('blocked');
      expect(draftIds()).toEqual([{ id: aResult.changes[0]!.id, author: a!.attemptId }, { id: bFragment.id, author: b!.attemptId }]);
    } else {
      const result = await cancelTicketWithDrafts(store, provider, lease, request);
      expect(result.retiredChanges).toEqual([aResult.changes[0]!.id]);
      expect(await cancelTicketWithDrafts(store, undefined, lease, request)).toEqual(result);
      await expect(cancelTicketWithDrafts(store, undefined, lease, { ...request, reason: 'A different request' }))
        .rejects.toMatchObject({ code: 'OPERATION_KEY_REUSED' });
      expect(readFileSync(path, 'utf8')).toBe(original.replace('last', 'last improved'));
      expect(draftIds()).toEqual([{ id: bFragment.id, author: b!.attemptId }]);
      expect(planTicket(store.view(), first!.id)).toMatchObject({ status: 'cancelled', history: [{ attemptId: a!.attemptId }] });
      expect(() => assertPlanFinishable(store.view())).toThrow(expect.objectContaining({ blockers: expect.arrayContaining([
        expect.objectContaining({ blockedBy: 'FirstLine' }),
      ]) }));
    }
    expect(readFileSync(join(root, 'page.txt'), 'utf8')).toBe(original);
  } finally {
    try { await workspace?.close(); } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
  }
}, 10_000);
