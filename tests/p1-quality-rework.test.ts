import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from '../src/baseline/baseline-git.ts';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { retireFailedAttemptDrafts } from '../src/collaboration/cancel-drafts.ts';
import { fragmentHistory, ledger, recoverGroup, workspaceSaves } from '../src/workspace/checkpoints.ts';
import { beginOperation, endOperation } from '../src/collaboration/contributions.ts';
import { dispatchPlan } from '../src/planning/control.ts';
import { bindAttempt, createPlanGroup, createPlanTicket, planTicket, reservePlan, revisePlanTicket, startAttempt, type SharedAssignment } from '../src/planning/plan.ts';
import { publishContribution } from '../src/publication/publication.ts';
import { mountWorkspace, type Workspace } from '../src/workspace/workspace.ts';
import { openWorkspaceStore, type WorkspaceIntent } from '../src/storage/workspace-store.ts';

const live = test.skipIf(process.platform !== 'win32' || process.env.OMP_CONDUCTOR_LIVE !== '1');
const check = 'feature-check';
const command = `const {existsSync,readFileSync}=require('node:fs'); const feature=readFileSync('feature.txt','utf8');
  if (feature==='invalid' || feature==='needs helper' && !existsSync('helper.txt')) process.exit(7);`;

for (const needsHelper of [false, true]) live(needsHelper ? 'P1 omitted draft check failure allows the same author to retry after its prerequisite lands' :
  'P1 unambiguous checked failure preserves drafts until explicit retirement and then dispatches same-ticket rework', async () => {
  const root = mkdtempSync(join(tmpdir(), 'conductor-p1-rework-'));
  const store = openWorkspaceStore(root, 'isolated');
  const former = process.env.OMP_CONDUCTOR_P0_CHECKS;
  let workspace: Workspace | undefined;
  try {
    process.env.OMP_CONDUCTOR_P0_CHECKS = JSON.stringify({ [check]: [process.execPath, '-e', command] });
    git(root, ['init', '-b', 'fixture']).check();
    writeFileSync(join(root, 'README.txt'), 'baseline');
    git(root, ['add', '--', 'README.txt']).check();
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'fixture']).check();
    const baseline = prepareBaseline(root);
    store.start('Verified same-ticket rework');
    const lease = store.claimCoordinator('coordinator');
    store.setBaseline(baseline, lease);
    const [feature, helper] = store.mutate(board => {
      createPlanGroup(board, 'writers');
      return ['Feature', 'Helper'].map(task => createPlanTicket(board, { group: 'writers', title: task, name: `Write${task}`,
        brief: 'Edit only the named file.', access: 'produce',
        criteria: ['The feature passes on the selected tree.'], resources: [`${task.toLowerCase()}.txt`], depends: [],
        submissionCheck: task === 'Feature' ? check : undefined }));
    }, lease);
    const provider = workspace = await mountWorkspace(baseline, lease.runEpoch);
    const { cwd, rootIdentity } = await recoverGroup(store, provider, 'writers');
    const start = (id: string) => store.mutate((board, db) => {
      const reservation = reservePlan(board, db, [id], lease.session)[0]!;
      return bindAttempt(board, startAttempt(board, reservation, cwd, rootIdentity), `session-${reservation.attemptId}`);
    }, lease);
    const a = start(feature!.id);
    const b = start(helper!.id);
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
      return publishContribution(store, provider, attempt, intent, { outcome, summary: 'Fixture handoff', evidence: ['selected fixture'] });
    };
    const authored = await save(a, 'feature.txt', needsHelper ? 'needs helper' : 'invalid');
    const sameGroupPrerequisite = needsHelper ? await save(b, 'helper.txt', 'helper') : undefined;
    const rejected = await publish(a, 'feature-first');
    expect(rejected).toMatchObject({ state: 'aborted', result: { failedCheck: { name: check, exitCode: 7 } } });
    expect(existsSync(join(root, 'feature.txt'))).toBe(false);
    expect(readFileSync(join(cwd, 'feature.txt'), 'utf8')).toBe(needsHelper ? 'needs helper' : 'invalid');
    if (sameGroupPrerequisite) {
      expect(rejected).toMatchObject({ result: { failedCheck: { possiblePrerequisites: [{ changeId: sameGroupPrerequisite.id }] } } });
      expect(planTicket(store.view(), a.id)).toMatchObject({ failures: 0, active: { attemptId: a.attemptId } });
      expect(await publish(b, 'helper-first')).toMatchObject({ state: 'succeeded' });
      expect(await publish(a, 'feature-retry')).toMatchObject({ state: 'succeeded' });
      expect(readFileSync(join(root, 'feature.txt'), 'utf8')).toBe('needs helper');
    } else {
      expect(rejected).toMatchObject({ result: { qualityFailures: [{ attemptId: a.attemptId, count: 1, pendingDrafts: [authored.id] }] } });
      expect(dispatchPlan(store.view(), 2).ids).not.toContain(a.id);
      const other = await save(b, 'helper.txt', 'unrelated work');
      const retire = { opKey: 'retire-bad-feature', ticketId: a.id, version: a.version, reason: 'Start over after inspecting the failed snapshot' };
      expect(await retireFailedAttemptDrafts(store, provider, lease, { ...retire, attemptId: b.attemptId }).catch(error => error))
        .toMatchObject({ message: expect.stringMatching(/verified failed attempt/) });
      expect(await retireFailedAttemptDrafts(store, provider, lease, { ...retire, attemptId: a.attemptId }))
        .toMatchObject({ state: 'retired', ticketId: a.id, retiredChanges: [authored.id] });
      expect(existsSync(join(cwd, 'feature.txt'))).toBe(false);
      expect(readFileSync(join(cwd, 'helper.txt'), 'utf8')).toBe('unrelated work');
      expect(ledger(store, b.group, tx => fragmentHistory(tx).map(f => [f.id, f.attemptId]), lease)).toEqual([[other.id, b.attemptId]]);
      expect(ledger(store, a.group, tx => workspaceSaves(tx.db, lease.goalId, 0).flatMap(save => save.fragments.map(f => f.id)), lease))
        .toContain(authored.id);
      expect(dispatchPlan(store.view(), 2).ids).not.toContain(a.id);
      store.mutate(board => {
        const ticket = planTicket(board, a.id);
        revisePlanTicket(board, ticket.id, ticket.version, { ...ticket, name: 'RepairFeature' });
      }, lease);
      const repaired = start(a.id);
      expect(repaired.attemptId).not.toBe(a.attemptId);
      expect(repaired.member).toBe('RepairFeature');
      await save(repaired, 'feature.txt', 'fixed');
      expect(await publish(repaired, 'feature-repair')).toMatchObject({ state: 'succeeded' });
      expect(readFileSync(join(root, 'feature.txt'), 'utf8')).toBe('fixed');
      expect(planTicket(store.view(), a.id)).toMatchObject({ failures: 1, history: [{ attemptId: a.attemptId }, { attemptId: repaired.attemptId }] });
    }
  } finally {
    if (former === undefined) delete process.env.OMP_CONDUCTOR_P0_CHECKS;
    else process.env.OMP_CONDUCTOR_P0_CHECKS = former;
    try { await workspace?.close(); } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
  }
}, 15_000);
