import { strict as assert } from 'node:assert';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { submitGroup } from '../src/planning/agreements.ts';
import { git } from '../src/baseline/baseline-git.ts';
import { analyzeProject, prepareBaseline } from '../src/baseline/baseline.ts';
import { recoverGroup } from '../src/workspace/checkpoints.ts';
import { beginOperation, endOperation } from '../src/collaboration/contributions.ts';
import { approveStagedOverlap, deliverProject } from '../src/delivery/delivery.ts';
import { bindAttempt, createPlanGroup, createPlanTicket, reservePlan, reviseGoalPlan, startAttempt } from '../src/planning/plan.ts';
import { publishContribution } from '../src/publication/publication.ts';
import { WorkspaceOwner } from '../src/host/dispatch.ts';
import { openWorkspaceStore } from '../src/storage/workspace-store.ts';
import { waitForReleasedWriters } from './p2-recovery-fixture.ts';

export const initial = 'north=0\nunchanged first boundary\ncenter=0\nunchanged second boundary\nsouth=0\n';
export const staged = initial.replace('north=0', 'north=1');
export const user = staged.replace('center=0', 'center=1');
export const checked = initial.replace('south=0', 'south=2');
export const combined = user.replace('south=0', 'south=2');
export const checks = JSON.stringify({ south: [process.execPath, '--no-env-file', '-e',
  `if(!require('fs').readFileSync('source.txt','utf8').includes('south=2')) process.exit(7)`] });

if (import.meta.main) await interrupt(...process.argv.slice(2) as [string, string, string]);

export async function interrupt(root: string, mode: string, boundary: string) {
  assert(mode === 'local' || mode === 'isolated');
  const store = openWorkspaceStore(root, mode);
  store.start('Change only the southern value');
  const lease = store.claimCoordinator('interrupted');
  if (boundary.startsWith('init')) {
    const digest = analyzeProject(root).initialization!.digest;
    store.beginIntent({ goalId: lease.goalId, runEpoch: lease.runEpoch, actorSid: lease.session, attemptId: 'coordinator',
      kind: 'initialization', expectedRevision: store.view().workspace!.goalRev, opKey: `initialize:${digest}` }, { digest });
    if (boundary !== 'initialize') prepareBaseline(root, digest);
    if (boundary !== 'initialize' && boundary !== 'initialized') throw new Error(`Missed initialization boundary ${boundary}`);
    process.exit(73);
  }
  const baseline = prepareBaseline(root);
  store.setBaseline(baseline, lease);
  const roles = { writer: 'Fixture writer' };
  const owner = new WorkspaceOwner(store, root, lease, 'Coordinator', 'Main');
  const provider = await owner.ensureProvider();
  const ticket = store.mutate(board => {
    board.hostMainSid = 'Main';
    reviseGoalPlan(board, 0, { text: board.goal, conditions: [{ id: 'South', text: 'Southern value verified' }] });
    createPlanGroup(board, 'values', { covers: ['South'], criteria: ['south'] });
    return createPlanTicket(board, { group: 'values', title: 'Update south', taskSummary: 'UpdateSouth', reviewSummary: 'VerifySouth',
      brief: board.goal, reviewer: '', role: 'writer', access: 'produce', criteria: ['south'], submissionCheck: 'south',
      covers: ['South'], resources: ['source.txt'], depends: [] }, roles).id;
  }, lease);
  const view = await recoverGroup(store, provider, 'values');
  const author = store.mutate((board, db) => {
    const [slot] = reservePlan(board, db, [ticket], lease.session, roles);
    return bindAttempt(board, startAttempt(board, slot!, view.cwd, view.rootIdentity), 'writer-session');
  }, lease);
  await beginOperation(store, provider, author, 'edit', ['source.txt']);
  const source = join(view.cwd, 'source.txt');
  writeFileSync(source, readFileSync(source, 'utf8').replace('south=0', 'south=2'));
  await waitForReleasedWriters(provider, 'values');
  assert.equal((await endOperation(store, provider, author, 'edit', true)).status, 'succeeded');
  const submitted = await publishContribution(store, provider, author, {
    goalId: lease.goalId, runEpoch: lease.runEpoch, actorSid: author.sid!, attemptId: author.attemptId,
    kind: 'contribution', expectedRevision: store.view().workspace!.goalRev, opKey: 'publish', authRev: author.authRev,
    mountGeneration: author.generation, rootIdentity: author.rootIdentity,
  }, { outcome: 'submit', summary: 'Southern value changed', evidence: ['south'] });
  assert.equal(submitted.state, 'succeeded', JSON.stringify(submitted.result));
  const accepted = store.mutate((board, db) => submitGroup(board, db, { groupId: 'values', planRev: board.groups![0]!.planRev }), lease);
  assert.equal(accepted.state, 'done', JSON.stringify(accepted));
  assert.equal(git(root, ['rev-parse', 'HEAD']).text(), baseline.head);
  const input = { action: 'finish', message: 'Update southern value' } as const;
  if (boundary === 'overlap') {
    const oid = git(root, ['hash-object', '-w', '--stdin'], { input: staged.replace('south=0', 'south=2') }).text();
    git(root, ['update-index', '--cacheinfo', `100644,${oid},source.txt`]).check();
    await deliverProject(store, provider, lease, 'first', input);
    const digest = store.view().freeze?.failure?.approval;
    assert(digest, JSON.stringify(store.view().freeze));
    assert.throws(() => approveStagedOverlap(store, 'not-main', digest));
    approveStagedOverlap(store, 'Main', digest);
    // The old decision must not transfer even when the selected index bytes are unchanged.
    writeFileSync(join(root, 'another.txt'), 'new user input');
    await deliverProject(store, provider, lease, 'second', input);
    assert.equal(git(root, ['rev-parse', 'HEAD']).text(), baseline.head);
    const replacement = store.view().freeze?.failure?.approval;
    assert(replacement && replacement !== digest, JSON.stringify(store.view().freeze));
    assert.throws(() => approveStagedOverlap(store, 'Main', digest));
    approveStagedOverlap(store, 'Main', replacement);
  }
  // Exit *after* the actual durable write. No fabricated journal, process identity, or Git result.
  const mutate = store.mutate;
  store.mutate = (change, current, options) => {
    const result = mutate(change, current, options);
    const delivery = store.view().delivery;
    if (delivery?.state === 'pending' && delivery.journal?.stage === boundary) process.exit(73);
    return result;
  };
  const delivered = await deliverProject(store, provider, lease, 'finish', input);
  if ((boundary === 'closed' || boundary === 'overlap' || boundary === 'clean') && store.view().closed) process.exit(73);
  throw new Error(`Missed ${boundary}: ${JSON.stringify(delivered)}`);
}
