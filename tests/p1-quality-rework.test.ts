import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from '../src/baseline/baseline-git.ts';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { checkRegistry } from '../src/collaboration/check-registry.ts';
import { submissionCheckDefinition } from '../src/collaboration/submission-check.ts';
import { fragmentHistory, ledger, recoverGroup, workspaceSaves } from '../src/workspace/checkpoints.ts';
import { beginOperation, endOperation } from '../src/collaboration/contributions.ts';
import { bindAttempt, createPlanGroup, planExecution, startAttempt, type SharedAssignment } from '../src/planning/plan.ts';
import { beginExecution } from './execution-fixture.ts';
import { publishContribution } from '../src/publication/publication.ts';
import { mountWorkspace, type Workspace } from '../src/workspace/workspace.ts';
import { openWorkspaceStore, type WorkspaceIntent } from '../src/storage/workspace-store.ts';

const live = test.skipIf(process.platform !== 'win32' || process.env.OMP_CONDUCTOR_LIVE !== '1');
const check = 'feature-check';
const command = `const {existsSync,readFileSync}=require('node:fs'); const feature=readFileSync('feature.txt','utf8');
  if (feature==='invalid' || feature==='needs helper' && !existsSync('helper.txt')) process.exit(7);`;

for (const needsHelper of [false, true]) live(needsHelper ? 'a failed check allows the same author to retry after a separate prerequisite lands' :
  'repeated failures preserve draft ownership and allow the same expert to fix and recheck', async () => {
  const root = mkdtempSync(join(tmpdir(), 'conductor-p1-rework-'));
  const store = openWorkspaceStore(root, 'isolated');
  const former = checkRegistry.current;
  let workspace: Workspace | undefined;
  try {
    const registry = { [check]: [process.execPath, '-e', command] };
    checkRegistry.current = registry;
    git(root, ['init', '-b', 'fixture']).check();
    writeFileSync(join(root, 'README.txt'), 'baseline');
    git(root, ['add', '--', 'README.txt']).check();
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'fixture']).check();
    const baseline = prepareBaseline(root);
    store.start('Verified same-attempt rework');
    const lease = store.claimCoordinator('coordinator');
    store.setBaseline(baseline, lease);
    store.mutate(board => { createPlanGroup(board, 'writers', { memberNames: ['Feature', 'Helper'] }); }, lease);
    const provider = workspace = await mountWorkspace(baseline, lease.runEpoch);
    const { cwd, rootIdentity } = await recoverGroup(store, provider, 'writers');
    const start = (name: string) => store.mutate(board => {
      const reservation = beginExecution(board, { name, parentSid: lease.session });
      return bindAttempt(board, startAttempt(board, reservation, cwd, rootIdentity), `session-${reservation.attemptId}`);
    }, lease);
    const a = start('Feature');
    const b = start('Helper');
    store.mutate(board => {
      board.requiredChecks = [{ name: check, definitionDigest: submissionCheckDefinition(check)!.digest,
        scope: 'development', ticketId: a.id, ticketVersion: a.version }];
    }, lease);
    async function save(attempt: SharedAssignment, path: string, text: string) {
      const key = crypto.randomUUID();
      await beginOperation(store, provider, attempt, key, [path]);
      writeFileSync(join(cwd, path), text);
      return (await endOperation(store, provider, attempt, key, true)).changes[0]!;
    }
    const publish = (attempt: SharedAssignment, opKey: string, outcome: 'ready' | 'submit' = 'submit') => {
      const intent: WorkspaceIntent = { goalId: lease.goalId, runEpoch: lease.runEpoch, actorSid: attempt.sid!,
        kind: 'contribution', expectedRevision: store.view().workspace!.goalRev, attemptId: attempt.attemptId, opKey,
        authRev: attempt.authRev, mountGeneration: attempt.generation, rootIdentity: attempt.rootIdentity };
      return publishContribution(store, provider, attempt, intent, { outcome, summary: 'Fixture handoff',
        evidence: ['selected fixture'] });
    };
    const authored = await save(a, 'feature.txt', needsHelper ? 'needs helper' : 'invalid');
    const other = await save(b, 'helper.txt', needsHelper ? 'helper' : 'unrelated work');
    const before = store.view();
    for (let i = 0; i < (needsHelper ? 1 : 4); i++) {
      const opKey = `feature-failure-${i}`;
      const rejected = await publish(a, opKey);
      expect(rejected).toMatchObject({ state: 'aborted', result: {
        code: 'CHECK_FAILED', reason: `CHECK_FAILED: Submission check ${check} exited with status 7.`,
      } });
      expect(store.receipt(rejected, a.attemptId, opKey)).toMatchObject({ state: 'aborted', result: null });
    }
    const after = store.view();
    expect(after.control).toEqual(before.control);
    expect(after.executions).toEqual(before.executions);
    expect(after.workspace!.head).toBe(before.workspace!.head);
    expect(existsSync(join(root, 'feature.txt'))).toBe(false);
    expect(readFileSync(join(cwd, 'feature.txt'), 'utf8')).toBe(needsHelper ? 'needs helper' : 'invalid');
    expect(ledger(store, a.group, tx => fragmentHistory(tx).map(f => [f.id, f.attemptId]), lease))
      .toEqual([[authored.id, a.attemptId], [other.id, b.attemptId]]);
    if (needsHelper) {
      expect(await publish(b, 'helper-first')).toMatchObject({ state: 'succeeded' });
      expect(await publish(a, 'feature-retry')).toMatchObject({ state: 'succeeded' });
      expect(readFileSync(join(cwd, 'feature.txt'), 'utf8')).toBe('needs helper');
      expect(readFileSync(join(root, 'feature.txt'), 'utf8')).toBe('needs helper');
      expect(readFileSync(join(root, 'helper.txt'), 'utf8')).toBe('helper');
    } else {
      await save(a, 'feature.txt', 'fixed');
      const published = await publish(a, 'feature-ready', 'ready');
      expect(published).toMatchObject({ state: 'succeeded', result: {
        checks: [{ name: check, outcome: 'passed', definitionDigest: expect.any(String) }],
      } });
      const verification = published.result;
      if (!verification || typeof verification !== 'object' || !('checks' in verification)) {
        throw new Error('The ready handoff returned no current submission check.');
      }
      expect(readFileSync(join(cwd, 'feature.txt'), 'utf8')).toBe('fixed');
      expect(readFileSync(join(root, 'feature.txt'), 'utf8')).toBe('fixed');
      expect(existsSync(join(root, 'helper.txt'))).toBe(false);
      expect(readFileSync(join(cwd, 'helper.txt'), 'utf8')).toBe('unrelated work');
      expect(ledger(store, b.group, tx => fragmentHistory(tx).map(f => [f.id, f.attemptId]), lease))
        .toEqual([[other.id, b.attemptId]]);
      expect(ledger(store, a.group, tx => workspaceSaves(tx.db, lease.goalId, 0).flatMap(save => save.fragments.map(f => f.id)), lease))
        .toContain(authored.id);
      checkRegistry.current = undefined;
      const unavailable = await publish(a, 'feature-unavailable');
      expect(unavailable).toMatchObject({ state: 'aborted', result: {
        code: 'CHECK_FAILED', reason: expect.stringContaining('unavailable'),
      } });
      expect(planExecution(store.view(), a.id).active?.attemptId).toBe(a.attemptId);
      checkRegistry.current = registry;
      expect(await publish(a, 'feature-unavailable')).toMatchObject({ state: 'aborted', result: null });
      await expect(publish(a, 'feature-unavailable', 'ready')).rejects.toThrow('KEY_REUSED');
      const submitted = await publish(a, 'feature-submit');
      expect(submitted).toMatchObject({ state: 'succeeded', result: {
        disposition: 'no_change', sealed: true, checks: verification.checks,
      } });
      expect(planExecution(store.view(), a.id).active).toBeUndefined();
    }
  } finally {
    checkRegistry.current = former;
    try { await workspace?.close(); } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
  }
}, 15_000);
