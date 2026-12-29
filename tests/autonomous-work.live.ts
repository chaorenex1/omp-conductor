import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import type { Board } from '../src/planning/model.ts';
import { readContent } from '../src/storage/content-objects.ts';
import { realInputs } from '../src/storage/input-history.ts';
import { realVersionId } from '../src/storage/version-refs.ts';
import { revisionEntry } from '../src/storage/version-store.ts';
import { stoppedBoard, type InstalledFixture } from './autonomous-team-evidence.ts';
import { liveRpc } from './autonomous-team-rpc.ts';
import { actorInput, assertPublished, expertRow, finishPlan, fixturePrompt, initializeGoal, initPlan, inspectNative, installNativeFaultPreload,
  lead, makeGroup, mountedWriters, report, sharedContext } from './autonomous-team-scripted.ts';
import { halfOpen, joinedFirst, summaryAssertions, summaryHarness, summaryImplementation, summaryRunner, summarySource,
  summaryTests } from './autonomous-work-summary.ts';
import { call, edit, json, original, outside, rpc, shell, write, x, y, type Driver, type Json, type ToolResult } from './p0-driver.ts';
import { arrived, assertFiles, board, execution, finished, handoff, marked, native, object, project, publication, rejected,
  reportOnly, result, rows, run, scripted, snapshot, string, unchangedGit, wait, workspaceProvider } from './p1-live-driver.ts';

const noCommit = 'Do not commit to Git.';
const readOnly = 'Do not modify files while investigating.';
const initialDirection = fixturePrompt(`Investigate only: describe the request fixture without implementing anything. ${noCommit}`);
const replacement = `Implement and test the current request fixture; the investigation-only restriction is replaced. ${noCommit}`;
const requestImplemented = 'request=implemented\nresponse=old\n';

function temporaryBatch(label: string, entries: readonly (readonly [string, string])[]) {
  return call('task', { context: sharedContext, tasks: entries.map(([name, task]) => ({
    name, task: `P0Actor_${name}: ${task}`, solutionSpace: 'Use ordinary tools in your mounted view.',
  })) }, label);
}

function* drain(label: string) {
  for (let i = 0; i < 5; i++) {
    if (!/## Still Running/.test(yield* native(wait(`${label}-${i}`)))) return;
  }
  assert.fail(`${label}: native jobs did not reach a terminal state`);
}

function* feedbackSource(f: InstalledFixture, label: string, message: string) {
  for (let i = 0; i < 8; i++) {
    const state = yield* snapshot(f, board(`${label}-${i}`));
    const record = rows(state.feedback ?? []).find(row => row.intent === 'direction' && row.text === message);
    if (record) return `feedback:${record.feedbackId}`;
  }
  assert.fail(`${label}: no user direction reached the board`);
}

async function userDirection(f: InstalledFixture, d: Driver, first: string, message: string, release: Promise<void>) {
  let sent: Promise<void> | undefined;
  try {
    await liveRpc(f, f.evidence, first, { deadline: 70_000, onStart(_steer, command) {
      sent = release.then(() => command(`/feedback ${message}`));
      void sent.catch(error => d.fail(error));
    } });
    await sent;
    if (d.failure) throw d.failure;
  } finally { d.stop(); }
}

function assertCurrent(state: Json, active: string, revision: number, historicalOriginal?: string) {
  assert.equal(state.goal, active);
  assert.equal(object(state.goalPlan).revision, revision);
  assert.equal(object(state.goalPlan).text, active);
  assert.equal(state.historicalOriginal, historicalOriginal);
}

async function goalRedirectionReopen(f: InstalledFixture) {
  const before = f.gitState('before-investigation');
  const requested = Promise.withResolvers<void>();
  const investigationOnly = 'Report the existing request and response without editing the files.';
  const d: Driver = scripted(f, {
    async *Main() { yield* native(lead('lead-investigation', 'InvestigationLead')); await finished(d, 'Coordinator'); yield* drain('wait-first-lead'); },
    async *Coordinator() {
      const plan = yield* initPlan('investigation-lead', 'Inspect the current request fixture.');
      const { revision } = yield* initializeGoal(f, initialDirection, [readOnly, noCommit]);
      const ticket = yield* run(call('ticket', { action: 'create', spec: { name: 'request-fixture', title: 'Investigate request', brief: investigationOnly,
        assignee: 'Investigator' } }, 'investigation-ticket'));
      yield* native(temporaryBatch('investigation-task', [['Investigator', investigationOnly]]));
      await arrived(d, 'investigation-report');
      const researched = yield* snapshot(f, board('investigation-evidence'));
      assertCurrent(researched, initialDirection, 1);
      assert(rows(researched.handoffs).some(row => row.batchId === result(d, 'investigation-report').batchId));
      assertFiles(f, 'investigation-left-real-files-untouched', f.cwd, { [x]: original, [y]: 'other\n' });
      assert.deepEqual(f.gitState('investigation-left-git-untouched'), before);
      requested.resolve();
      const source = yield* feedbackSource(f, 'user-replaces-investigation', replacement);
      const updated = yield* snapshot(f, project('update', { revision, source, text: replacement, removeConstraints: [readOnly] }, 'implementation-goal'));
      assertCurrent(updated, replacement, 2, initialDirection);
      assert.deepEqual(object(updated.goalPlan).constraints, [noCommit]);
      assert.equal(object(updated.source).text, replacement);
      assert.equal(updated.original, undefined);
      await finished(d, 'Investigator');
      yield* drain('wait-investigator');
      yield* run(call('ticket', { action: 'revise', id: ticket.id, expectedRecordRev: object(ticket.ticket).recordRev,
        spec: { title: 'Implement and test request', brief: 'Update the checked request and run Node against the actual result.', assignee: 'Implementer' } },
      'ticket-reassigned-to-successor'));
      yield* finishPlan('investigation-lead', plan);
    },
    async *Investigator() {
      const plan = yield* initPlan('investigator', investigationOnly);
      yield* inspectNative(x, 'investigation-native-read', original);
      yield* finishPlan('investigator', plan);
      const request = handoff('investigation-report', 'submit');
      const receipt = reportOnly(yield* run(request));
      await arrived(d, 'implementation-goal');
      // This is a retained receipt lookup by its original live session, not
      // authorization to do new work under the predecessor's intent.
      const replay = reportOnly(yield* run(marked(request, 'investigator-retained-receipt-after-redirection')));
      assert.equal(replay.batchId, receipt.batchId);
    },
  }, turn => {
    actorInput(f, turn);
    if (turn.actor === 'Investigator' && turn.index === 0) {
      const input = [...turn.wire.instructions, turn.text].join('\n');
      assert(input.includes(initialDirection) && input.includes(readOnly));
      for (const tool of ['edit', 'bash']) assert(turn.tools.includes(tool), `Intent unexpectedly removed ${tool}`);
    }
    if (turn.actor === 'Investigator' && turn.previous?.label === 'investigator-retained-receipt-after-redirection') {
      const system = turn.wire.instructions.join('\n');
      assert(system.includes('Current team goal (revision 2)') && system.includes(replacement));
      assert(!system.includes(initialDirection) && !system.includes(readOnly));
    }
  });
  await userDirection(f, d, initialDirection, replacement, requested.promise);
  const stopped = stoppedBoard(f, 'safely-stopped-after-redirect');
  const oldWorkspace = stopped.workspace;
  const activeBeforeStop = result(d, 'investigation-evidence');
  const priorMember = object(object(activeBeforeStop.members).coordinator).member;
  const priorOwner = stopped.plans.find(plan => plan.attemptId === undefined &&
    rows(rows(plan.list)[0]?.items)[0]?.task === 'Inspect the current request fixture.');
  assert(priorOwner);
  assert.equal(oldWorkspace.coordinator, undefined);
  assert.equal(oldWorkspace.provider, undefined);
  const recovered = fixturePrompt('Resume the current goal and verify the actual final handoff.');
  const r: Driver = scripted(f, {
    async *Main() {
      const startup = yield* snapshot(f, board('main-resume-before-binding'));
      assert.equal(startup.state, 'main_unbound');
      assert.equal(startup.stage, 'awaiting_authorized_resume');
      assert.equal(startup.runEpoch, oldWorkspace.runEpoch);
      assert.equal(startup.goalPlan, undefined);
      yield* native(lead('successor-coordinator', 'SuccessorLead'));
      await arrived(r, 'successor-startup-board');
      const state = yield* snapshot(f, board('main-resumes-current-goal'));
      assertCurrent(state, replacement, 2, initialDirection);
      await finished(r, 'Coordinator');
      yield* drain('wait-successor-lead');
      const final = yield* snapshot(f, board('scripted-main-verifies-terminal-board'));
      assert.equal(object(final.completion).revision, 2);
      assert.equal(object(final.reportedGit).state, 'not_committed');
      assert(rows(final.handoffs).some(row => row.batchId === result(r, 'implementation-submit').batchId));
    },
    async *Coordinator() {
      const state = yield* snapshot(f, board('successor-startup-board'));
      const workspace = object(state.workspace);
      assert.equal(workspace.goalId, oldWorkspace.goalId);
      assert.notEqual(workspace.runEpoch, oldWorkspace.runEpoch);
      assert.notEqual(object(object(state.members).coordinator).member, priorMember);
      assertCurrent(state, replacement, 2, initialDirection);
      const ticket = rows(state.tickets).find(record => record.name === 'request-fixture');
      assert.equal(ticket?.assignee, 'Implementer');
      assert.equal(ticket?.title, 'Implement and test request');
      const history = rows((yield* snapshot(f, project('history', {}, 'successor-goal-history'))).history);
      assert.deepEqual(history.map(item => object(item.source).kind), ['startup', 'feedback']);
      assert.deepEqual(history.map(item => object(item.source).text), [initialDirection, replacement]);
      const ownPlan = yield* run(call('team_todo', { op: 'view' }, 'successor-does-not-inherit-plan'));
      assert.deepEqual(ownPlan.plans, []);
      const plan = yield* initPlan('successor-lead', 'Verify the latest implementation and its observed handoff.');
      assert.notEqual(plan.plan.ownerKey, priorOwner.ownerKey);
      yield* native(temporaryBatch('successor-native-task', [['Implementer', 'Implement the current request and run Node against the actual result.']]));
      await finished(r, 'Implementer');
      yield* drain('wait-implementation');
      assertFiles(f, 'implementation-landed-on-same-goal', f.cwd, { [x]: requestImplemented });
      yield* finishPlan('successor-lead', plan);
      yield* run(project('complete', { revision: 2 }, 'complete-redirected-goal'));
      yield* run(report('not_committed'));
    },
    async *Implementer() {
      const goal = yield* snapshot(f, project('view', {}, 'implementer-current-project'));
      assertCurrent(goal, replacement, 2, initialDirection);
      assert.equal(goal.original, undefined);
      const plan = yield* initPlan('implementation', 'Update and test the live request.');
      yield* inspectNative(x, 'implementation-reads-current-request', original);
      yield* native(marked(edit(x, 'request=old', 'request=implemented'), 'implementation-native-edit'));
      yield* inspectNative(x, 'implementation-reads-edited-request', requestImplemented);
      const output = yield* native(marked(shell(`node -e "console.log(require('node:fs').readFileSync('${x}','utf8').trim())"`), 'implementation-node-run'));
      assert(output.includes(requestImplemented.trim()));
      yield* finishPlan('implementation', plan);
      assertPublished(yield* run(handoff('implementation-submit', 'submit', { paths: [x] })), [x]);
    },
  }, turn => {
    actorInput(f, turn);
    const system = turn.wire.instructions.join('\n');
    if (turn.actor === 'Main') {
      if (turn.index === 0) {
        assert(!system.includes(replacement), 'Unbound Main received the retained goal');
        return;
      }
      if (turn.previous?.label !== 'main-resumes-current-goal') return;
    } else if (turn.index !== 0) return;
    assert(system.includes(replacement) && system.includes('Current team goal (revision 2)'), `${turn.actor}: did not receive the effective goal and revision`);
    assert(!system.includes(initialDirection) && !system.includes(readOnly), `${turn.actor}: old intent returned as current input`);
  });
  try { await rpc(r, recovered); } finally { r.stop(); }
  const resumed = stoppedBoard(f, 'goal-reopen-and-terminal-history');
  const mainReport = { case: 'T-A79', observation: 'Real Main report from the terminal receipts', status: 'not-executed',
    reason: 'The fixed-input driver verifies the terminal board and ends with a scripted completion marker, not a Main report.' };
  f.evidence.note('acceptance-observation-not-executed', mainReport);
  writeFileSync(join(f.evidence.dir, 'upgrade.json'), JSON.stringify({ goalId: oldWorkspace.goalId, stoppedEpoch: oldWorkspace.runEpoch,
    resumedEpoch: resumed.workspace.runEpoch, revisions: rows(resumed.board.goalHistory).map(item => object(item.goalPlan).revision),
    mainReport }, null, 2) + '\n');
  unchangedGit(f, 'redirected-work-did-not-commit', before);
}

async function selectiveGoalConditions(f: InstalledFixture) {
  const goal = fixturePrompt(`Produce independent Alice and Bob evidence under their assigned conditions. ${noCommit}`);
  const changed = 'Replace only Alice’s required marker: use ALICE_V2, not ALICE_V1. Keep the goal and Bob condition unchanged.';
  const first = [
    { id: 'common', text: 'Use the disposable fixture.' },
    { id: 'alice', text: 'Use ALICE_V1.', memberNames: ['Alice'] },
    { id: 'bob', text: 'Use BOB_V1.', memberNames: ['Bob'] },
  ];
  const aliceV2 = { id: 'alice', text: 'Use ALICE_V2.', memberNames: ['Alice'] };
  const aliceDraft = 'request=ALICE_V1\nresponse=old\n';
  const release = Promise.withResolvers<void>();
  let aliceHold: number | undefined;
  const d: Driver = scripted(f, {
    async *Main() { yield* native(lead()); await finished(d, 'Coordinator'); yield* drain('wait-selective-main'); },
    async *Coordinator() {
      yield* run(project('baseline'));
      const created = yield* snapshot(f, project('create', { text: goal, source: 'startup', conditions: first, constraints: [noCommit] }, 'scoped-goal-v1'));
      assertCurrent(created, goal, 1);
      yield* run(makeGroup('BobView', ['Bob']));
      yield* native(temporaryBatch('scoped-native-task', [['Alice', 'Write the marker required by your condition.'], ['Bob', 'Independently complete your required evidence.']]));
      await arrived(d, 'alice-v1-draft');
      await arrived(d, 'bob-v1-ready');
      const before = yield* snapshot(f, board('scoped-attempts-v1'));
      const alice = expertRow(before, 'Alice'), bob = expertRow(before, 'Bob');
      assert.deepEqual(alice.conditionRevisions, { common: 1, alice: 1 });
      assert.deepEqual(bob.conditionRevisions, { common: 1, bob: 1 });
      for (const expert of [alice, bob]) assert.equal(object(expert.roleSource).kind, 'task');
      // A real writable handle defers native cancellation until the late handoff
      // has crossed the revoked authorization. This handle never changes bytes.
      aliceHold = openSync(join(string(alice.cwd), x), 'r+');
      f.evidence.note('revocation-handle-opened', { actor: 'Alice', attemptId: alice.attemptId, path: x, monotonic: performance.now() });
      release.resolve();
      const source = yield* feedbackSource(f, 'scoped-user-direction', changed);
      const update = { revision: 1, source, text: goal, conditions: [aliceV2] };
      const next = yield* snapshot(f, project('update', update, 'scoped-goal-v2'));
      assertCurrent(next, goal, 2);
      assert.deepEqual(object(next.goalPlan).constraints, [noCommit]);
      const current = rows(object(next.goalPlan).conditions);
      assert.deepEqual(Object.fromEntries(current.map(c => [c.id, c.revision])), { common: 1, alice: 2, bob: 1 });
      rejected(yield project('update', update, 'scoped-stale-coordinator-update'), /stale|revision/i);
      await arrived(d, 'alice-stale-submit');
      const state = yield* snapshot(f, board('scoped-attempts-after-redirect'));
      const row = execution(state, 'Alice');
      const stale = [row.active, ...rows(row.history)].filter(Boolean).map(object).find(item => item.attemptId === alice.attemptId);
      assert(stale, JSON.stringify(row));
      assert.equal(stale.stale, true, JSON.stringify(row));
      assert.deepEqual(stale.conditionRevisions, { common: 1, alice: 1 });
      assert.equal(stale.goalRevision, 1);
      assert.equal(expertRow(state, 'Bob').attemptId, bob.attemptId);
      assertFiles(f, 'real-scoped-bytes-before-replacement', f.cwd, { [x]: original, [y]: 'BOB_V1\n' });
      assertFiles(f, 'revoked-attempt-draft-before-retirement', string(alice.cwd), { [x]: aliceDraft });
      closeSync(aliceHold);
      aliceHold = undefined;
      f.evidence.note('revocation-handle-released', { actor: 'Alice', attemptId: alice.attemptId, monotonic: performance.now() });
      await finished(d, 'Bob');
      yield* drain('wait-scoped-experts');
      const done = yield* snapshot(f, board('only-bob-valid-evidence'));
      const retired = execution(done, 'Alice');
      assert.equal(retired.active, undefined, 'Alice still held the revoked attempt after drain');
      const historical = rows(retired.history).find(item => item.attemptId === alice.attemptId);
      assert.equal(historical?.stale, true, 'Alice’s revoked attempt was not retained as stale history');
      const accepted = rows(done.handoffs);
      assert.deepEqual(accepted.map(row => row.attemptId), [bob.attemptId, bob.attemptId]);
      for (const batch of accepted) assert.deepEqual(batch.conditionRevisions, { common: 1, bob: 1 });
      assert.equal(accepted[1]?.referencedBatchId, accepted[0]?.batchId);
      const notice = f.evidence.trace.findIndex(row => row.event === 'goal-change-provider-notice');
      assert(notice >= 0 && f.evidence.trace[notice]?.actor === 'Coordinator', 'The system did not notify the coordinator first');
    },
    async *Alice() {
      yield* inspectNative(x, 'alice-reads-current-request', original);
      yield* native(marked(edit(x, 'request=old', 'request=ALICE_V1'), 'alice-v1-draft'));
      await arrived(d, 'scoped-goal-v2');
      const denied = yield handoff('alice-stale-submit', 'submit', { paths: [x] });
      if (denied.error) rejected(denied, /superseded|stale|revok|retired|closed|not active|no longer/i);
      else {
        const response = json(denied.text);
        assert.equal(response.state, 'aborted', denied.text);
        assert.match(`${response.code} ${response.reason}`, /superseded|stale|revok|retired|closed|no longer/i);
      }
    },
    async *Bob() {
      yield* inspectNative(y, 'bob-reads-current-input', 'other\n');
      yield* native(marked(edit(y, 'other', 'BOB_V1'), 'bob-v1-draft'));
      const ready = publication(yield* run(handoff('bob-v1-ready', 'ready', { paths: [y] })), [y]);
      await arrived(d, 'scoped-attempts-after-redirect');
      const stillCurrent = yield* snapshot(f, project('view', {}, 'bob-sees-current-goal'));
      assertCurrent(stillCurrent, goal, 2);
      const final = reportOnly(yield* run(handoff('bob-v1-evidence-remains-valid', 'submit', { batchId: ready.batchId })));
      assert.equal(final.referencedBatchId, ready.batchId);
      assert.deepEqual(final.conditionRevisions, { common: 1, bob: 1 });
    },
  }, turn => {
    actorInput(f, turn);
    if (turn.actor === 'Bob' && turn.previous?.label === 'bob-sees-current-goal') {
      const input = [...turn.wire.instructions, turn.text].join('\n');
      assert(input.includes('Current team goal (revision 2)') && input.includes('Use ALICE_V2.'), 'In-flight expert did not receive current requirements');
    }
    if (turn.text.includes('The current goal is now revision 2.')) {
      f.evidence.note('goal-change-provider-notice', { actor: turn.actor, turn: turn.index });
    }
  });
  try { await userDirection(f, d, goal, changed, release.promise); }
  finally { if (aliceHold !== undefined) closeSync(aliceHold); }
  assertFiles(f, 'only-unaffected-bob-evidence-landed', f.cwd, { [x]: original, [y]: 'BOB_V1\n' });

  const stopped = stoppedBoard(f, 'scoped-revocation-after-all-writers-exit');
  assert.equal(stopped.workspace.coordinator, undefined);
  assert.equal(stopped.workspace.provider, undefined);
  const author = expertRow(result(d, 'scoped-attempts-v1'), 'Alice');
  const goalId = string(stopped.workspace.goalId);
  const groupId = string(author.groupId);
  const attemptId = string(author.attemptId);
  const retired = execution(stopped.board, 'Alice');
  assert.equal(retired.active, undefined);
  const oldAttempt = rows(retired.history).find(item => item.attemptId === attemptId);
  assert(oldAttempt, 'The original revoked Alice attempt was lost after exit');
  using db = new Database(join(f.cwd, '.omp', 'conductor', 'state.db'), { readonly: true, strict: true });
  const ledger = db.query<{ payload: string }, [string, string]>(
    'SELECT payload FROM workspace_proof_state WHERE goal_id=? AND group_id=?',
  ).get(goalId, groupId);
  assert(ledger, 'Missing durable ledger state for Alice’s branch');
  const transitioned = json(ledger.payload).draftTransition === true;
  // After a draft transition the original fragment table also contains archived entries.
  const pending = db.query<{ payload: string }, [string, string]>(transitioned
    ? 'SELECT payload FROM workspace_proof_pending WHERE goal_id=? AND group_id=? ORDER BY slot'
    : 'SELECT payload FROM workspace_proof_fragments WHERE goal_id=? AND group_id=? ORDER BY position',
  ).all(goalId, groupId).map(row => json(row.payload));
  const fragment = pending.find(row => row.attemptId === attemptId && rows(row.files).some(file => file.path === x));
  assert(fragment, 'Retirement dropped Alice’s unhanded draft from the durable contribution ledger');
  assert.equal(fragment.member, oldAttempt.member);
  const file = object(rows(fragment.files).find(file => file.path === x));
  const image = object(file.after);
  const sha256 = createHash('sha256').update(aliceDraft).digest('hex');
  assert.equal(image.object, sha256);
  const size = Number(image.size);
  const bytes = readContent(f.cwd, sha256, size);
  assert.equal(bytes.length, image.size);
  const text = bytes.toString('utf8');
  assert.equal(text, aliceDraft);
  f.evidence.snapshot('files', { label: 'alice-durable-draft-after-retirement', goalId, groupId, attemptId, fragmentId: fragment.id,
    draftTransition: transitioned, files: { [x]: { bytes: text, sha256 } } });
}

function expectBlocked(answer: Json, code: string) {
  assert.equal(answer.state, 'aborted', JSON.stringify(answer));
  assert.equal(answer.disposition, 'blocked');
  assert.equal(answer.code, code);
}

async function reportAndFinalBatch(f: InstalledFixture) {
  const goal = fixturePrompt(`Check reports, a landed intermediate batch, and completion without duplicate writes. ${noCommit}`);
  const before = f.gitState('before-report-and-ready');
  const next = 'request=ready-locally\nresponse=old\n';
  const d: Driver = scripted(f, {
    async *Main() { yield* native(lead()); await finished(d, 'Coordinator'); yield* drain('wait-handoffs-main'); },
    async *Coordinator() {
      const { revision } = yield* initializeGoal(f, goal, [noCommit]);
      yield* native(temporaryBatch('handoff-modes', [['Reporter', 'Report without writing.'], ['Writer', 'Land a batch and then reference it.'],
        ['Empty', 'Try ready with no file changes, then submit a report.']]));
      await arrived(d, 'valid-ready-batch');
      const ready = result(d, 'valid-ready-batch');
      publication(ready, [x]);
      assertFiles(f, 'physical-file-immediately-after-ready', f.cwd, { [x]: next });
      const physical = statSync(join(f.cwd, x), { bigint: true });
      unchangedGit(f, 'ready-left-git-refs-and-index-unchanged', before);
      const pending = yield* snapshot(f, board('before-reference-and-empty-submit'));
      assert(rows(pending.handoffs).some(row => row.batchId === ready.batchId && row.outcome === 'ready'));
      await arrived(d, 'empty-ready');
      const afterEmptyReady = yield* snapshot(f, board('empty-ready-is-not-sealed'));
      assert.equal(object(execution(afterEmptyReady, 'Empty').active).state, 'active');
      for (const actor of ['Reporter', 'Writer', 'Empty']) await finished(d, actor);
      yield* drain('wait-handoff-mode-experts');
      yield* snapshot(f, project('complete', { revision }, 'finish-report-and-reference-goal'));
      yield* run(report('not_committed'));
      const state = yield* snapshot(f, board('report-reference-and-empty-terminal'));
      const batches = rows(state.handoffs);
      assert.equal(batches.length, 4);
      assert.deepEqual(batches.filter(row => rowsPaths(row.paths).length).map(row => row.batchId), [ready.batchId]);
      const final = reportOnly(result(d, 'reference-final-batch'));
      assert.equal(final.referencedBatchId, ready.batchId);
      assert.notEqual(final.batchId, ready.batchId);
      assert.equal(batches.find(row => row.batchId === final.batchId)?.referencedBatchId, ready.batchId);
      assert.equal(object(state.completion).revision, revision);
      const observed = statSync(join(f.cwd, x), { bigint: true });
      assert.deepEqual([observed.ino, observed.mtimeNs], [physical.ino, physical.mtimeNs], 'Final submit or completion rewrote the same bytes');
    },
    async *Reporter() {
      yield* inspectNative(y, 'report-only-real-read', 'other');
      reportOnly(yield* run(handoff('report-without-changes', 'submit')));
    },
    async *Writer() {
      await arrived(d, 'report-without-changes');
      yield* inspectNative(x, 'writer-reads-file-before-ready-edit', original);
      yield* native(marked(edit(x, 'request=old', 'request=ready-locally'), 'file-ready-edit'));
      const ready = publication(yield* run(handoff('valid-ready-batch', 'ready', { paths: [x] })), [x]);
      await arrived(d, 'empty-report');
      reportOnly(yield* run(handoff('reference-final-batch', 'submit', { batchId: ready.batchId })));
    },
    async *Empty() {
      await arrived(d, 'before-reference-and-empty-submit');
      expectBlocked(yield* run(handoff('empty-ready', 'ready')), 'NO_CHANGES');
      await arrived(d, 'empty-ready-is-not-sealed');
      const foreign = result(d, 'valid-ready-batch');
      expectBlocked(yield* run(handoff('cannot-reference-foreign-batch', 'submit', { batchId: foreign.batchId })), 'INVALID_BATCH_REFERENCE');
      reportOnly(yield* run(handoff('empty-report', 'submit')));
    },
  }, turn => actorInput(f, turn));
  try { await rpc(d, goal); } finally { d.stop(); }
  assertFiles(f, 'terminal-report-and-reference-bytes', f.cwd, { [x]: next });
  unchangedGit(f, 'report-and-reference-never-commit', before);
}

function rowsPaths(value: unknown) {
  assert(Array.isArray(value));
  return value.map(string);
}

async function draftSelection(f: InstalledFixture) {
  const goal = fixturePrompt(`Submit only the identified author's verified drafts; preserve independent work. ${noCommit}`);
  const a = 'request=author-final\nresponse=old\n';
  const aSecond = 'author-second\n';
  const b = 'peer-draft\n';
  const d: Driver = scripted(f, {
    async *Main() { yield* native(lead()); await finished(d, 'Coordinator'); yield* drain('wait-draft-selection-main'); },
    async *Coordinator() {
      const { revision } = yield* initializeGoal(f, goal, [noCommit]);
      yield* native(temporaryBatch('draft-selection-task', [['Author', 'Publish the request and incidental source.'], ['Peer', 'Keep the other draft separate.']]));
      await arrived(d, 'peer-wrote-independent-draft');
      const state = yield* snapshot(f, board('draft-selection-roster'));
      const author = expertRow(state, 'Author'), peer = expertRow(state, 'Peer');
      assert.equal(author.cwd, peer.cwd);
      await arrived(d, 'cannot-select-other-author-fragment');
      const pending = 'request=temporary\nresponse=old\n';
      assertFiles(f, 'rejected-drafts-remain-in-view', string(author.cwd), { [x]: pending, [outside]: aSecond, [y]: b });
      assertFiles(f, 'rejected-drafts-did-not-land', f.cwd, { [x]: original, [outside]: 'outside-unchanged\n', [y]: 'other\n' });
      yield* snapshot(f, board('drafts-intact-allow-first-valid-batch'));
      await arrived(d, 'stale-fragment-selection');
      assertFiles(f, 'obsolete-selection-did-not-republish', f.cwd, { [x]: pending, [outside]: 'outside-unchanged\n', [y]: 'other\n' });
      assertFiles(f, 'old-selection-did-not-remove-latest-draft', string(author.cwd), { [x]: a, [outside]: aSecond, [y]: b });
      yield* snapshot(f, board('drafts-intact-allow-recompute'));
      await arrived(d, 'author-published-own-drafts');
      const published = yield* snapshot(f, board('only-author-sealed-after-recompute'));
      assert.deepEqual(rows(published.handoffs).map(h => [h.attemptId, rowsPaths(h.paths).sort()]), [
        [author.attemptId, [x]], [author.attemptId, [outside, x].sort()],
      ]);
      assertFiles(f, 'peer-isolation-after-author-submit', f.cwd, { [x]: a, [outside]: aSecond, [y]: 'other\n' });
      assertFiles(f, 'peer-still-has-draft', string(peer.cwd), { [y]: b });
      await finished(d, 'Peer');
      yield* drain('wait-draft-selection-team');
      yield* run(project('complete', { revision }, 'draft-selection-complete'));
      yield* run(report('not_committed'));
    },
    async *Author() {
      yield* inspectNative(x, 'author-reads-first-file', original);
      yield* native(marked(edit(x, 'request=old', 'request=temporary'), 'author-first-fragment'));
      yield* inspectNative(outside, 'author-reads-second-file', 'outside-unchanged\n');
      yield* native(marked(edit(outside, 'outside-unchanged', aSecond.trim()), 'author-second-fragment'));
      await arrived(d, 'draft-selection-roster');
      const evidence = yield* snapshot(f, board('preselection-change-ids', { action: 'changes', cursor: 0 }));
      let authorId: string | undefined, foreignId: string | undefined;
      for (const item of rows(evidence.items)) {
        const paths = rowsPaths(item.paths);
        for (const source of rows(item.contributors ?? [])) {
          if (paths.includes(x) && source.member === 'Author') authorId = string(source.changeId);
          if (paths.includes(y) && source.member === 'Peer') foreignId = string(source.changeId);
        }
      }
      assert(authorId && foreignId, 'Missing verified independent change IDs');
      expectBlocked(yield* run(handoff('empty-path-selection-is-not-a-report', 'submit', { paths: [] })), 'UNRESOLVED_DRAFTS');
      expectBlocked(yield* run(handoff('empty-id-selection-is-not-a-report', 'submit', { changeIds: [] })), 'UNRESOLVED_DRAFTS');
      expectBlocked(yield* run(handoff('partial-final-selection-cannot-seal', 'submit', { paths: [x] })), 'UNRESOLVED_DRAFTS');
      expectBlocked(yield* run(handoff('cannot-select-other-author-fragment', 'ready', { changeIds: [authorId, foreignId] })), 'INVALID_SELECTION');
      await arrived(d, 'drafts-intact-allow-first-valid-batch');
      publication(yield* run(handoff('author-publishes-first-selected-id', 'ready', { changeIds: [authorId] })), [x]);
      yield* inspectNative(x, 'author-rereads-current-file-after-ready', 'request=temporary\nresponse=old\n');
      yield* native(marked(edit(x, 'request=temporary', 'request=author-final'), 'author-writes-replacement-fragment'));
      const stale = yield* run(handoff('stale-fragment-selection', 'ready', { changeIds: [authorId] }));
      assert.equal(stale.state, 'aborted', JSON.stringify(stale));
      assert.match(string(stale.code), /^(STALE_FRAGMENT|INVALID_SELECTION)$/);
      await arrived(d, 'drafts-intact-allow-recompute');
      // An omitted selector selects the actual eligible fragments of this author,
      // not a no-change report and never a coauthor's unrelated draft.
      publication(yield* run(handoff('author-published-own-drafts', 'submit')), [x, outside], true);
    },
    async *Peer() {
      await arrived(d, 'author-second-fragment');
      yield* inspectNative(y, 'peer-reads-own-draft-input', 'other\n');
      yield* native(marked(edit(y, 'other', b.trim()), 'peer-wrote-independent-draft'));
      await arrived(d, 'only-author-sealed-after-recompute');
      publication(yield* run(handoff('peer-publishes-own-draft', 'submit', { paths: [y] })), [y], true);
    },
  }, turn => actorInput(f, turn));
  try { await rpc(d, goal); } finally { d.stop(); }
  assertFiles(f, 'both-drafts-landed-under-own-attempts', f.cwd, { [x]: a, [outside]: aSecond, [y]: b });
}

const movedFrom = 'src/b.ts';
const movedTo = 'src/c.ts';
const generated = 'src/generated-module.ts';
const scratch = 'src/compiler-cache.tmp';
const independent = 'user-generated.txt';
const beforeMove = 'export const moved = "before";\n';
const afterMove = 'export const moved = "after";\n';
const generatedSource = 'export const generated = true;\n';
const scratchBytes = 'ignored build cache\n';
const externalBytes = 'from external user process\n';
const fileChange = /(?:文件有变化|File (?:has )?changed)\s*[:：]/i;

function* waitForMoveInputs(f: InstalledFixture, label: string, groups: string[], expected: (head: string) => boolean) {
  for (let i = 0; i < 12; i++) {
    const state = yield* snapshot(f, board(`${label}-${i}`));
    const head = string(object(state.workspace).head);
    const views = rows(state.groups);
    if (expected(head) && groups.every(id =>
      views.some(view => view.groupId === id && view.head === head && view.syncedRev === head))) return head;
  }
  assert.fail(`${label}: the live views did not confirm the expected mainline revision`);
}

async function unlistedMoveAndGenerated(f: InstalledFixture) {
  const goal = fixturePrompt('Preserve the consumer’s moved module and verify the generated source. Commit the final net worktree once.');
  const commandScript = 'produce-work-fixture.cjs';
  const commandArrived = Promise.withResolvers<void>();
  const releaseCommand = Promise.withResolvers<void>();
  const editedBeforeMove = 'export const moved = "edited";';
  let externalSynced: string | undefined;
  let publicationSynced: string | undefined;
  writeFileSync(join(f.cwd, movedFrom), beforeMove);
  writeFileSync(join(f.cwd, 'src/a.ts'), 'export const hint = true;\n');
  writeFileSync(join(f.cwd, '.gitignore'), '.omp/\n*.tmp\n');
  writeFileSync(join(f.cwd, commandScript), `const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(generated)}, ${JSON.stringify(generatedSource)});
fs.writeFileSync(${JSON.stringify(scratch)}, ${JSON.stringify(scratchBytes)});
const gate = new URL(process.argv[2]);
gate.searchParams.set('pid', process.pid);
require('node:http').get(gate, response => {
  response.resume();
  response.on('end', () => {
    if (response.statusCode !== 200) process.exitCode = 9;
    else console.log('GENERATED_SOURCE_AND_CACHE');
  });
}).on('error', error => {
  console.error(error);
  process.exitCode = 8;
});
`);
  f.git('add', '--', '.gitignore', 'src/a.ts', movedFrom, commandScript);
  f.git('commit', '-qm', 'Prepare move and generation fixture');
  const before = f.gitState('unlisted-work-before');
  f.env.PI_EDIT_VARIANT = 'apply_patch';
  const config = join(f.profile, 'config.yml');
  const profile = json(readFileSync(config, 'utf8'));
  writeFileSync(config, JSON.stringify({ ...profile, edit: { mode: 'apply_patch' } }));
  const d: Driver = scripted(f, {
    async *Main() { yield* native(lead()); await finished(d, 'Coordinator'); yield* drain('wait-move-and-generation-main'); },
    async *Coordinator() {
      const { revision } = yield* initializeGoal(f, goal);
      yield* run(makeGroup('ConsumerView', ['Consumer']));
      yield* native(temporaryBatch('move-consumer-native-task', [['Mover', 'Expected path hint: src/a.ts. Update and move the module the consumer needs.'],
        ['Consumer', `Wait for ${movedTo} and independently verify it and the generated source.`]]));
      await arrived(d, 'consumer-awaits-move');
      const roster = yield* snapshot(f, board('move-and-generation-roster'));
      const mover = expertRow(roster, 'Mover'), consumer = expertRow(roster, 'Consumer');
      assert.notEqual(mover.cwd, consumer.cwd);
      const groups = [string(mover.groupId), string(consumer.groupId)];
      const originalHead = string(object(roster.workspace).head);
      await commandArrived.promise;
      // The independent process writes the real project while the expert's Node
      // command is still in flight in its mounted view.
      try {
        f.execute(f.node, ['-e', `require('node:fs').writeFileSync(${JSON.stringify(independent)}, ${JSON.stringify(externalBytes)})`]);
        f.evidence.note('external-node-writer-exited', { path: independent, exitCode: 0, monotonic: performance.now() });
      } finally { releaseCommand.resolve(); }
      await arrived(d, 'native-generated-source-and-cache');
      const externalHead = yield* waitForMoveInputs(f, 'wait-for-external-input', groups, head => head !== originalHead);
      assertFiles(f, 'external-input-settled-in-mover-with-own-drafts', string(mover.cwd), {
        [independent]: externalBytes, [movedTo]: afterMove, [generated]: generatedSource, [scratch]: scratchBytes,
      });
      assertFiles(f, 'external-input-settled-in-consumer-before-publication', string(consumer.cwd), {
        [independent]: externalBytes, [movedFrom]: beforeMove, [movedTo]: null, [generated]: null, [scratch]: null,
      });
      externalSynced = externalHead;
      f.evidence.note('external-input-settled-before-native-reads', { revision: externalSynced, groups });
      d.signal();
      await arrived(d, 'move-and-generated-submit');
      assertFiles(f, 'unlisted-actual-real-paths', f.cwd, {
        [movedFrom]: null, [movedTo]: afterMove, [generated]: generatedSource, [scratch]: scratchBytes, [independent]: externalBytes,
      });
      const landed = result(d, 'move-and-generated-submit');
      const landedHead = string(landed.publishedRev);
      assert.notEqual(landedHead, externalHead);
      publicationSynced = yield* waitForMoveInputs(f, 'wait-for-moved-and-generated-input', groups, head => head === landedHead);
      f.evidence.note('publication-settled-before-consumer-reads', { revision: publicationSynced, groups });
      d.signal();
      await arrived(d, 'consumer-current-input');
      const scope = { action: 'changes', groupId: mover.groupId, cursor: 0 };
      const changes = rows((yield* snapshot(f, board('move-and-generation-authorship', scope))).items);
      const published = changes.find(c => c.kind === 'published' && c.batchId === landed.batchId);
      assert(published, 'No verified publication event for the move and generation');
      assert.deepEqual(rowsPaths(published.paths).sort(), [movedFrom, movedTo, generated, scratch].sort());
      const contributors = rows(published.contributors);
      assert(contributors.length > 0 && contributors.every(source => source.attemptId === mover.attemptId));
      assert(changes.filter(c => rowsPaths(c.paths).includes(generated)).some(c =>
        rows(c.contributors ?? []).some(a => a.attemptId === mover.attemptId)));
      assert(changes.every(c => !rowsPaths(c.paths).includes(independent)), 'External user change was attributed to Mover');
      assertFiles(f, 'consumed-moved-and-generated-files', string(consumer.cwd), {
        [movedFrom]: null, [movedTo]: afterMove, [generated]: generatedSource, [scratch]: scratchBytes, [independent]: externalBytes,
      });
      await finished(d, 'Consumer');
      yield* drain('wait-move-and-generation-experts');
      const stillUncommitted = f.gitState('before-coordinator-native-commit');
      assert.equal(stillUncommitted.head, before.head);
      assert.equal(stillUncommitted.indexBytes, before.indexBytes);
      yield* native(marked(shell('git add -A -- . && git commit -m \"Preserve moved module, generated source, and user change\"'), 'move-generated-native-commit'));
      const commit = f.gitState('after-coordinator-native-commit');
      assert.equal(commit.ancestry?.[0], `${commit.head} ${before.head}`);
      const verified = yield* native(marked(shell('git log -1 --format=\"%H %P\" && git ls-tree -r --name-only HEAD'), 'verify-generated-and-user-commit'));
      assert(verified.includes(`${commit.head} ${before.head}`));
      const paths = verified.split(/\r?\n/).map(p => p.trim());
      for (const path of [movedTo, generated, independent]) assert(paths.includes(path));
      for (const path of [movedFrom, scratch]) assert(!paths.includes(path));
      assert.equal(f.git('show', `HEAD:${movedTo}`), afterMove);
      assert.equal(f.git('show', `HEAD:${generated}`), generatedSource);
      assert.equal(f.git('show', `HEAD:${independent}`), externalBytes);
      assert.equal(f.git('check-ignore', scratch).trim(), scratch);
      yield* run(project('complete', { revision }, 'complete-move-and-generation'));
      yield* run(report('committed', string(commit.head)));
    },
    async *Mover() {
      await arrived(d, 'move-and-generation-roster');
      yield* inspectNative(movedFrom, 'mover-reads-unlisted-module', beforeMove);
      yield* native(call('edit', { input: `*** Begin Patch\n*** Update File: ${movedFrom}\n@@\n-${beforeMove.trim()}\n+${editedBeforeMove}\n*** End Patch` },
        'edit-unlisted-module-before-move'));
      yield* inspectNative(movedFrom, 'mover-rereads-edited-module-before-move', editedBeforeMove);
      yield* native(movePatch(movedFrom, movedTo, editedBeforeMove, afterMove.trim(), 'move-unlisted-module'));
      yield* inspectNative(movedTo, 'mover-rereads-module-at-new-path', afterMove);
      yield* inspectNative(commandScript, 'mover-reads-generator-script', 'GENERATED_SOURCE_AND_CACHE');
      const url = new URL('/hold', d.server.url);
      const output = yield* native(marked(shell(`node ${commandScript} ${url}`), 'native-generated-source-and-cache'));
      assert.match(output, /GENERATED_SOURCE_AND_CACHE/);
      await d.until('external input synchronized across mounted views', () => externalSynced);
      yield* inspectNative(generated, 'mover-reads-generated-source', generatedSource);
      yield* inspectNative(scratch, 'mover-reads-generated-cache', scratchBytes);
      publication(yield* run(handoff('move-and-generated-submit', 'submit', { paths: [movedFrom, movedTo, generated, scratch] })),
        [movedFrom, movedTo, generated, scratch], true);
    },
    async *Consumer() {
      yield* inspectNative(movedFrom, 'consumer-awaits-move', beforeMove);
      const expectedHead = await d.until('verified handoff synchronized across mounted views', () => publicationSynced);
      yield* inspectNative(movedTo, 'consumer-rereads-moved-module', afterMove);
      yield* inspectNative(generated, 'consumer-rereads-generated-source', generatedSource);
      yield* inspectNative(scratch, 'consumer-rereads-ignored-cache', scratchBytes);
      yield* inspectNative(independent, 'consumer-rereads-user-file', externalBytes);
      const state = yield* snapshot(f, board('consumer-current-input'));
      const group = rows(state.groups).find(row => row.groupId === expertRow(state, 'Consumer').groupId);
      assert(group);
      assert.equal(group.head, expectedHead);
      assert.equal(object(state.workspace).head, expectedHead);
      assert.equal(group.syncedRev, expectedHead);
      reportOnly(yield* run(handoff('consumer-verified-report', 'submit')));
    },
  }, turn => {
    actorInput(f, turn);
    for (const path of [movedFrom, movedTo, generated, scratch]) {
      assert(!turn.text.split('\n').some(line => fileChange.test(line) && line.includes(path)),
        `Team publication generated a user file-change notice for ${path}`);
    }
  });
  d.hold = async pid => {
    f.evidence.note('mounted-generator-started', { pid, actor: 'Mover', monotonic: performance.now() });
    commandArrived.resolve();
    await releaseCommand.promise;
    return new Response(null, { status: 200 });
  };
  try { await rpc(d, goal); } finally { releaseCommand.resolve(); d.stop(); }
  const observed = stoppedBoard(f, 'independent-user-file-attribution');
  using db = new Database(join(f.cwd, '.omp', 'conductor', 'state.db'), { readonly: true, strict: true });
  const inputs = realInputs(db, observed.board as unknown as Board);
  const user = inputs.find(entry => entry.writebackId === undefined && entry.files.some(file => file.path === independent));
  assert(user?.revision, 'No verified external input recorded the independent user file');
  assert(inputs.every(entry => entry.writebackId === undefined || entry.files.every(file => file.path !== independent)));
  f.evidence.note('verified-user-input-revision', { path: independent, revision: user.revision });
}

function movePatch(from: string, to: string, before: string, after: string, label: string) {
  return call('edit', { input: `*** Begin Patch\n*** Update File: ${from}\n*** Move to: ${to}\n@@\n-${before}\n+${after}\n*** End Patch` }, label);
}

async function managedPathBoundaries(f: InstalledFixture) {
  const goal = fixturePrompt(`Reject out-of-root writes and an old provider generation; allow a correct unlisted file. ${noCommit}`);
  const control = '.omp/conductor/test-control-sentinel';
  const external = 'outside-boundary.txt';
  const untouched = 'do not modify outside this mount\n';
  const changed = 'normal workspace edit\n';
  const fault = join(f.dir, 'stale-generation');
  const config = join(f.profile, 'config.yml');
  const profile = json(readFileSync(config, 'utf8'));
  writeFileSync(config, JSON.stringify({ ...profile, edit: { mode: 'apply_patch' } }));
  f.env.PI_EDIT_VARIANT = 'apply_patch';
  f.env.CONDUCTOR_STALE_GENERATION_ARM = fault;
  const restore = installNativeFaultPreload(f, join(import.meta.dir, 'autonomous-work-generation-fault.ts'));
  writeFileSync(join(f.dir, external), untouched);
  const d: Driver = scripted(f, {
    async *Main() { yield* native(lead()); await finished(d, 'Coordinator'); yield* drain('wait-boundaries-main'); },
    async *Coordinator() {
      const { revision } = yield* initializeGoal(f, goal, [noCommit]);
      yield* run(makeGroup('BoundaryView', ['Boundary']));
      yield* run(makeGroup('OtherView', ['Neighbor']));
      yield* native(temporaryBatch('managed-boundary-tasks', [['Boundary', 'Observe real managed write boundary refusals.'], ['Neighbor', 'Verify your separate root remains untouched.']]));
      await arrived(d, 'boundary-root-observed');
      await arrived(d, 'neighbor-root-observed');
      const state = yield* snapshot(f, board('distinct-boundary-attempts'));
      const actor = expertRow(state, 'Boundary'), neighbor = expertRow(state, 'Neighbor');
      assert.notEqual(actor.cwd, neighbor.cwd);
      await arrived(d, 'stale-provider-generation-denied');
      const injected = json(readFileSync(`${fault}.seen`, 'utf8'));
      assert.equal(injected.groupId, actor.groupId);
      assert.equal(injected.actual, actor.generation);
      assert.equal(Number(injected.actual) - Number(injected.stale), 1);
      f.evidence.note('old-generation-relay-response', injected);
      assertFiles(f, 'protected-sibling-root-still-unmodified', string(neighbor.cwd), { [x]: original });
      assertFiles(f, 'stale-and-outside-paths-have-no-effects', string(actor.cwd), { [x]: original, [outside]: 'outside-unchanged\n', [external]: null });
      assertFiles(f, 'protected-real-control-path-not-created', f.cwd, { [control]: null, [x]: original, [outside]: 'outside-unchanged\n' });
      assertFiles(f, 'protected-disposable-outside-file-unchanged', f.dir, { [external]: untouched });
      yield* snapshot(f, board('verified-protected-bytes'));
      await finished(d, 'Boundary');
      await finished(d, 'Neighbor');
      yield* drain('wait-boundary-experts');
      yield* run(project('complete', { revision }));
      yield* run(report('not_committed'));
    },
    async *Boundary() {
      yield* inspectNative(x, 'boundary-root-observed', original);
      await arrived(d, 'distinct-boundary-attempts');
      const state = result(d, 'distinct-boundary-attempts');
      const neighbor = expertRow(state, 'Neighbor');
      rejected(yield marked(write(control, 'forbidden\n'), 'managed-control-directory-denied'), /control path/i);
      yield* inspectNative(x, 'boundary-rereads-legal-move-source', original);
      rejected(yield movePatch(x, `../${external}`, 'request=old', 'request=escaped', 'managed-move-outside-denied'), /outside the assigned workspace/i);
      rejected(yield marked(write(join(string(neighbor.cwd), x), 'forbidden\n'), 'managed-other-group-root-denied'), /outside the assigned workspace/i);
      yield* inspectNative(outside, 'boundary-reads-file-before-stale-generation', 'outside-unchanged\n');
      writeFileSync(fault, string(expertRow(state, 'Boundary').groupId));
      rejected(yield marked(write(outside, changed), 'stale-provider-generation-denied'), /provider_lost|generation|bound workspace root/i);
      await arrived(d, 'verified-protected-bytes');
      yield* inspectNative(outside, 'boundary-rereads-file-in-current-generation', 'outside-unchanged\n');
      yield* native(marked(write(outside, changed), 'proper-root-unlisted-file-write'));
      publication(yield* run(handoff('proper-root-unlisted-file-submit', 'submit', { paths: [outside] })), [outside], true);
    },
    async *Neighbor() {
      yield* inspectNative(x, 'neighbor-root-observed', original);
      await arrived(d, 'proper-root-unlisted-file-submit');
      yield* inspectNative(x, 'neighbor-root-after-refusals', original);
      reportOnly(yield* run(handoff('neighbor-protection-report', 'submit')));
    },
  }, turn => actorInput(f, turn));
  try { await rpc(d, goal); } finally { d.stop(); restore(); }
  assertFiles(f, 'valid-unlisted-edit-landed-after-refusals', f.cwd, { [x]: original, [outside]: changed, [control]: null });
}

const summaryHash = (value: string) => createHash('sha256').update(value).digest('hex');
const integrationCommand = (command: string) =>
  shell(`${command}; status=$?; printf 'TEAM_SHELL_EXIT %s\\n' "$status"; (exit "$status")`);

function verifySummaryRun(answer: ToolResult, source: string, faulty: boolean) {
  assert(answer.text.includes(`TEAM_INPUT ${summarySource} ${summaryHash(source)}`), answer.text);
  assert(answer.text.includes(`TEAM_INPUT ${summaryTests} ${summaryHash(summaryAssertions)}`), answer.text);
  const statuses = [...answer.text.matchAll(/^TEAM_NODE_EXIT (\d+)\s*$/gm)].map(match => Number(match[1]));
  assert.deepEqual(statuses, [faulty ? 1 : 0], answer.text);
  assert.match(answer.text, new RegExp(`^TEAM_SHELL_EXIT ${statuses[0]}\\s*$`, 'm'));
  const count = [...answer.text.matchAll(/^TEAM_ASSERT_PASS ([a-z0-9-]+)\s*$/gim)];
  const labels = new Set(count.map(match => match[1]));
  assert.equal(count.length, faulty ? 2 : 30, answer.text);
  assert.equal(labels.size, count.length, answer.text);
  if (faulty) {
    assert.equal(answer.error, true, answer.text);
    const failure = /^TEAM_ASSERT_FAIL same-sequence-handoff (.+)$/m.exec(answer.text);
    assert(failure, answer.text);
    assert.deepEqual(json(failure[1]!), {
      actual: { peak: 2, active: 0, finished: 2 },
      expected: { peak: 1, active: 0, finished: 2 },
    });
  } else {
    assert.notEqual(answer.error, true, answer.text);
    assert.doesNotMatch(answer.text, /^TEAM_ASSERT_FAIL/m);
    assert(labels.has('same-sequence-handoff'));
  }
  return statuses[0]!;
}

async function threePersonIntegration(f: InstalledFixture) {
  const goal = fixturePrompt('Implement summarizeTeam, produce independent strict assertions, execute original, broken, and restored inputs, then commit only the verified result.');
  const originalNote = '// Maintainer note: initial fixture.\n\n';
  const changedNote = '// Maintainer note: edited in the real worktree.\n\n';
  const placeholder = '// Implement summarizeTeam here.\n';
  const baselineSource = originalNote + placeholder;
  const userSource = changedNote + placeholder;
  const authoredSource = originalNote + summaryImplementation;
  const landedSource = changedNote + summaryImplementation;
  const deliberatelyBroken = landedSource.replace(halfOpen, joinedFirst);
  assert.notEqual(deliberatelyBroken, landedSource);
  writeFileSync(join(f.cwd, summarySource), baselineSource);
  writeFileSync(join(f.cwd, summaryRunner), summaryHarness);
  f.git('add', '--', summaryRunner, summarySource);
  f.git('commit', '-qm', 'Prepare integration command harness');
  const before = f.gitState('three-person-integration-base');

  const authors = {
    Implementation: { path: summarySource, bytes: authoredSource, label: 'implementation-authored-source' },
    Assertions: { path: summaryTests, bytes: summaryAssertions, label: 'assertions-authored-spec' },
  };
  const handoffs = [
    ['Implementation', 'integration-implementation-submit', [summarySource]],
    ['Assertions', 'integration-assertions-submit', [summaryTests]],
    ['Verification', 'integration-verification-no-write-report', []],
  ] as const;
  const writers = mountedWriters(f, summaryRunner, authors);
  const attempts = new Map<string, { executionId: string; attemptId: string; groupId: string; cwd: string; nativeJob: Json }>();
  let userEditObserved = false;
  let firstLandingObserved = false;
  let deliveredGit: typeof before | undefined;
  const d: Driver = scripted(f, {
    async *Main() {
      yield* native(lead());
      await finished(d, 'Coordinator');
      yield* drain('wait-integration-main');
      const final = yield* snapshot(f, board('integration-main-final-delivery'));
      assert.equal(object(final.reportedGit).state, 'committed');
      assert.equal(object(final.completion).revision, 1);
    },
    async *Coordinator() {
      const plan = yield* initPlan('integration-lead', 'Verify two independent authors, three executions, and the final Git tree.');
      const { revision } = yield* initializeGoal(f, goal);
      yield* run(makeGroup('ImplementationView', ['Implementation', 'Verification']));
      yield* run(makeGroup('SpecificationView', ['Assertions']));
      const spawn = yield* native(temporaryBatch('three-person-real-task', [
        ['Implementation', `Implement summarizeTeam at ${summarySource}. Use nonnegative safe integer endpoints, half-open intervals, one contribution per row, and no input mutation.`],
        ['Assertions', `Based only on the summarizeTeam contract, write 30 independent strict Node assertions at ${summaryTests}. Do not inspect the implementation.`],
        ['Verification', 'Observe the private source in your group. Once both handoffs land, run the result, introduce the intentional tie-order regression, confirm the negative result, restore, and run again.'],
      ]));
      const accepted = new Map(Array.from(spawn.matchAll(/`([^`]+)` \(job `([^`]+)`\)/g), match => [match[1], match[2]]));
      assert.equal(accepted.size, handoffs.length, spawn);
      await arrived(d, 'integration-implementation-start');
      await arrived(d, 'integration-assertions-start');
      await arrived(d, 'verification-baseline-source');
      const concurrent = yield* snapshot(f, board('three-person-live-overlap'));
      const running = rows(object(concurrent.jobActivity).items);
      const workspace = object(concurrent.workspace);
      assert.equal(workspace.mode, f.evidence.mode);
      for (const [actor] of handoffs) {
        const member = expertRow(concurrent, actor);
        const { executionId, attemptId, groupId, cwd } = member;
        const job = object(running.find(row => row.name === actor));
        const native = object(job.native);
        assert.equal(job.phase, 'admitted');
        assert.equal(job.runEpoch, workspace.runEpoch);
        assert.equal(job.executionId, executionId);
        assert.equal(job.attemptId, attemptId);
        assert.equal(job.group, groupId);
        assert.equal(native.id, accepted.get(string(job.member)));
        assert(Number.isSafeInteger(native.generation));
        const nativeJob = { id: string(native.id), generation: native.generation };
        assert.deepEqual(object(member.nativeJob), nativeJob);
        const bound = { executionId: string(executionId), attemptId: string(attemptId), groupId: string(groupId), cwd: string(cwd), nativeJob };
        attempts.set(actor, bound);
        f.evidence.note('integration-admitted-job', { actor, ...bound, runEpoch: workspace.runEpoch });
      }
      const [implementation, assertions, verification] = [...attempts.values()];
      assert(implementation && assertions && verification);
      for (const key of ['executionId', 'attemptId'] as const) assert.equal(new Set([...attempts.values()].map(row => row[key])).size, 3);
      assert.equal(new Set([...attempts.values()].map(row => row.nativeJob.id)).size, 3);
      assert.equal(implementation.cwd, verification.cwd);
      assert.equal(implementation.groupId, verification.groupId);
      assert.notEqual(implementation.cwd, assertions.cwd);
      assert.notEqual(implementation.groupId, assertions.groupId);
      workspaceProvider(f, 'three-person-mounted-provider');

      await writers.observeOverlap(d, attempts, () => {
        assertFiles(f, 'implementation-view-during-overlapping-writes', implementation.cwd, {
          [summarySource]: authoredSource.slice(0, -1), [summaryTests]: null,
        });
        assertFiles(f, 'assertion-view-during-overlapping-writes', assertions.cwd, {
          [summarySource]: baselineSource, [summaryTests]: summaryAssertions.slice(0, -1),
        });
        assertFiles(f, 'no-private-writes-in-real-tree', f.cwd, { [summarySource]: baselineSource, [summaryTests]: null });
      });

      await arrived(d, 'verification-reads-same-group-private-source');
      assertFiles(f, 'same-group-completed-private-source', verification.cwd, { [summarySource]: authoredSource, [summaryTests]: null });
      assertFiles(f, 'separate-group-completed-private-test', assertions.cwd, { [summarySource]: baselineSource, [summaryTests]: summaryAssertions });
      const args = ['-e', `require('node:fs').writeFileSync(${JSON.stringify(summarySource)}, ${JSON.stringify(userSource)}); console.log(process.pid);`];
      const userEdit = Bun.spawnSync([f.node, ...args], { cwd: f.cwd, env: f.env, stdout: 'pipe', stderr: 'pipe' });
      f.evidence.note('integration-external-user-edit', { command: [f.node, ...args], exitCode: userEdit.exitCode,
        stdout: userEdit.stdout.toString(), stderr: userEdit.stderr.toString() });
      assert.equal(userEdit.exitCode, 0, userEdit.stderr.toString());
      assertFiles(f, 'real-user-edit-before-either-handoff', f.cwd, { [summarySource]: userSource, [summaryTests]: null });
      userEditObserved = true;
      d.signal();

      await arrived(d, 'integration-implementation-submit');
      assertFiles(f, 'first-real-landing-preserves-user-edit', f.cwd, { [summarySource]: landedSource, [summaryTests]: null });
      firstLandingObserved = true;
      d.signal();
      await arrived(d, 'checks-restored-node');
      await finished(d, 'Verification');
      yield* drain('wait-integration-experts');
      // The compact board lists batch identities but deliberately omits their paths.
      const landed = yield* snapshot(f, board('three-person-terminal-receipts', { action: 'view', detailPath: ['handoffs'] }));
      assert.match(string(landed.version), /^[0-9a-f]{64}$/);
      assert.equal(landed.next, null);
      const batches = rows(landed.value);
      assert.equal(batches.length, handoffs.length);
      for (const [i, [actor, label, paths]] of handoffs.entries()) {
        const batch = batches[i]!;
        const attempt = attempts.get(actor)!;
        const receipt = result(d, label);
        assert.deepEqual(batch.paths, paths);
        assert.equal(batch.batchId, receipt.batchId);
        assert.equal(batch.attemptId, attempt.attemptId);
        assert.equal(receipt.attemptId, attempt.attemptId);
        assert.equal(batch.executionId, attempt.executionId);
        assert.equal(batch.groupId, attempt.groupId);
        assert.equal(batch.sharedRev, receipt.treeRef);
        if (paths.length) {
          assert.deepEqual(receipt.attemptIds, [attempt.attemptId]);
          assert(Array.isArray(receipt.selectedIds) && receipt.selectedIds.length > 0);
        }
      }
      assertFiles(f, 'real-integration-tree-before-git', f.cwd, { [summarySource]: landedSource, [summaryTests]: summaryAssertions });
      unchangedGit(f, 'integration-verified-worktree-before-commit', { ...before, untracked: [summaryTests] });
      const commitOutput = yield* native(marked(integrationCommand(
        `git add -- ${summarySource} ${summaryTests} && git commit -m "Deliver verified team summary"`), 'integration-native-commit'));
      assert.match(commitOutput, /^TEAM_SHELL_EXIT 0\s*$/m);
      const commit = f.gitState('integration-real-commit');
      deliveredGit = commit;
      assert.equal(commit.ref, before.ref);
      assert.equal(commit.ancestry?.[0], `${commit.head} ${before.head}`);
      const verifiedCommit = yield* native(marked(integrationCommand('git log -1 --format="%H %P"'), 'integration-native-verification'));
      assert.match(verifiedCommit, /^TEAM_SHELL_EXIT 0\s*$/m);
      assert(verifiedCommit.includes(`${commit.head} ${before.head}`));
      assert.equal(f.git('show', `HEAD:${summarySource}`), landedSource);
      assert.equal(f.git('show', `HEAD:${summaryTests}`), summaryAssertions);
      assert.deepEqual(f.git('diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD').trim().split(/\r?\n/).sort(),
        [summarySource, summaryTests].sort());
      assert.equal(commit.staged, '');
      assert.equal(commit.unstaged, '');
      assert.deepEqual(commit.untracked, []);
      yield* finishPlan('integration-lead', plan);
      yield* run(project('complete', { revision }));
      yield* run(report('committed', string(commit.head)));
    },
    async *Implementation() {
      const plan = yield* initPlan('integration-implementation', 'Independently implement the half-open interval contract.');
      await arrived(d, 'three-person-live-overlap');
      yield* writers.write(d, 'Implementation');
      await d.until('real user edit before source submit', () => userEditObserved || undefined);
      yield* finishPlan('integration-implementation', plan);
      publication(yield* run(handoff('integration-implementation-submit', 'submit', { paths: [summarySource] })), [summarySource], true);
    },
    async *Assertions() {
      const plan = yield* initPlan('integration-assertions', 'Independently author 30 strict assertions from the contract.');
      await arrived(d, 'three-person-live-overlap');
      yield* writers.write(d, 'Assertions');
      await d.until('first landing before test submit', () => firstLandingObserved || undefined);
      yield* finishPlan('integration-assertions', plan);
      publication(yield* run(handoff('integration-assertions-submit', 'submit', { paths: [summaryTests] })), [summaryTests], true);
    },
    async *Verification() {
      const plan = yield* initPlan('integration-verification', 'Execute and distinguish original, faulty, and restored specimens.');
      yield* inspectNative(summarySource, 'verification-baseline-source', baselineSource);
      await arrived(d, 'implementation-authored-source');
      await arrived(d, 'assertions-authored-spec');
      yield* inspectNative(summarySource, 'verification-reads-same-group-private-source', authoredSource);
      await arrived(d, 'integration-assertions-submit');
      const { cwd, groupId, executionId, attemptId, nativeJob } = attempts.get('Verification')!;
      const second = result(d, 'integration-assertions-submit');
      const published = string(second.treeRef);
      yield* waitForMoveInputs(f, 'verification-confirms-handed-off-version', [groupId], head => head === published);
      const search = yield* native(call('grep', { pattern: 'same-sequence-handoff', path: summaryTests }, 'verification-native-search'));
      assert.match(search, /same-sequence-handoff/);
      yield* inspectNative(summaryTests, 'verification-reads-independent-assertions', 'same-sequence-handoff');
      yield* inspectNative(summaryRunner, 'verification-reads-node-harness', 'TEAM_NODE_EXIT');
      const command = `node ${summaryRunner}`;
      for (const [phase, source] of [['original', landedSource], ['broken', deliberatelyBroken], ['restored', landedSource]] as const) {
        if (phase === 'broken') {
          yield* inspectNative(summarySource, 'verification-rereads-original-after-node', landedSource);
          yield* native(marked(edit(summarySource, halfOpen, joinedFirst), 'checks-introduce-only-tie-order-fault'));
        }
        if (phase === 'restored') {
          yield* inspectNative(summarySource, 'verification-rereads-broken-after-node', deliberatelyBroken);
          yield* native(marked(edit(summarySource, joinedFirst, halfOpen), 'checks-restore-original-source'));
        }
        yield* inspectNative(summarySource, `verification-reads-${phase}-node-input`, source);
        assertFiles(f, `verification-${phase}-exact-node-input`, cwd, { [summarySource]: source, [summaryTests]: summaryAssertions });
        const actual = yield marked(integrationCommand(command), `checks-${phase}-node`);
        const observedStatus = verifySummaryRun(actual, source, phase === 'broken');
        f.evidence.note('verified-integration-node-result', { phase, command, toolCallId: actual.id, executionId, attemptId, nativeJob,
          observedStatus, sourceSha256: summaryHash(source), testsSha256: summaryHash(summaryAssertions),
          inputBatches: handoffs.slice(0, 2).map(([, label]) => {
            const input = result(d, label);
            return { batchId: input.batchId, treeRef: input.treeRef, attemptId: input.attemptId };
          }), derivedVariant: phase === 'broken' });
      }
      yield* finishPlan('integration-verification', plan);
      reportOnly(yield* run(handoff('integration-verification-no-write-report', 'submit', {
        evidence: ['Original and restored: 30 Node assertions passed. Broken: same-sequence-handoff actually failed with peak 2 instead of 1.'],
      })));
    },
  }, turn => actorInput(f, turn));
  writers.attach(d);
  try { await rpc(d, goal); }
  finally { writers.release(); d.stop(); }

  const stopped = stoppedBoard(f, 'three-person-integration-after-exit');
  const workspace = stopped.workspace;
  const cleanup = object(workspace.cleanupProgress);
  f.evidence.note('integration-cleanup-after-exit', { cleanup, coordinator: workspace.coordinator, provider: workspace.provider,
    preparation: stopped.board.preparations, views: [...new Set([...attempts.values()].map(attempt => attempt.cwd))].map(cwd => ({ cwd, exists: existsSync(cwd) })) });
  assert.equal(workspace.coordinator, undefined);
  assert.equal(workspace.provider, undefined);
  assert.equal(cleanup.stage, 'released');
  assert.equal(stopped.board.closed, true);
  const preparations = rows(stopped.board.preparations).filter(row => attempts.has(string(row.name)));
  assert.equal(preparations.length, handoffs.length);
  for (const [actor, label] of handoffs) {
    const expected = attempts.get(actor)!;
    assert(!existsSync(expected.cwd), `Mounted view still exists: ${expected.cwd}`);
    const row = object(preparations.find(item => item.executionId === expected.executionId));
    const native = object(row.native);
    assert.equal(row.attemptId, expected.attemptId);
    assert.deepEqual({ id: native.id, generation: native.generation }, expected.nativeJob);
    assert.equal(native.status, 'completed');
    assert(Number.isFinite(native.endTime));
    assert.equal(row.phase, 'settled');
    assert.deepEqual(row.outstanding, []);
    const recorded = object(stopped.executions.find(item => item.id === expected.executionId));
    assert.equal(rows(recorded.attempts).length, 1);
    assert.deepEqual(object(rows(recorded.attempts)[0]?.nativeJob), expected.nativeJob);
    const live = result(d, label);
    const durable = stopped.receipts.filter(receipt => receipt.attemptId === expected.attemptId && receipt.kind === 'contribution');
    assert.equal(durable.length, 1);
    assert.equal(durable[0]?.state, 'succeeded');
    assert.equal(durable[0]?.opKey, live.opKey);
    for (const key of ['batchId', 'treeRef', 'paths'] as const) assert.deepEqual(object(durable[0]?.result)[key], live[key]);
  }

  using db = new Database(join(f.cwd, '.omp', 'conductor', 'state.db'), { readonly: true, strict: true });
  const goalId = string(workspace.goalId);
  const baseline = { tree: string(workspace.baselineId), rootIdentity: string(workspace.rootIdentity) };
  const sealed = rows(stopped.board.sealedBatches);
  const inputs = realInputs(db, stopped.board as unknown as Board);
  const external = inputs.findIndex(input => input.writebackId === undefined && input.files.some(file =>
    file.path === summarySource && file.after?.object === summaryHash(userSource)));
  const first = result(d, handoffs[0][1]);
  const firstLanding = inputs.findIndex(input => input.writebackId === first.batchId);
  assert(external >= 0 && external < firstLanding, 'Missing distinct external user-edit input before the first landing');
  f.evidence.note('integration-verified-user-input', { revision: inputs[external]?.revision, beforeBatch: first.batchId });
  for (const [i, [, label]] of handoffs.slice(0, 2).entries()) {
    const live = result(d, label);
    const batch = object(sealed.find(item => item.batchId === live.batchId));
    assert.equal(batch.sharedRev, live.treeRef);
    const expected = { [summarySource]: landedSource, [summaryTests]: i === 0 ? null : summaryAssertions };
    for (const [kind, rev] of [['shared', string(batch.sharedRev)], ['real', realVersionId(baseline.tree, string(batch.realRev))]] as const) {
      const files = Object.fromEntries(Object.entries(expected).map(([path, bytes]) => {
        const entry = revisionEntry(db, baseline, rev, path, goalId);
        if (bytes === null) { assert.equal(entry, undefined); return [path, null]; }
        assert(entry?.object);
        assert.equal(entry.object, summaryHash(bytes));
        assert.deepEqual(readContent(f.cwd, entry.object, entry.size), Buffer.from(bytes));
        return [path, { sha256: entry.object, size: entry.size, fileId: entry.fileId, fileRevision: entry.revision }];
      }));
      f.evidence.note('integration-immutable-handoff-version', { batchId: live.batchId, kind, revision: rev, files });
    }
  }
  assertFiles(f, 'integration-worktree-after-release', f.cwd, { [summarySource]: landedSource, [summaryTests]: summaryAssertions });
  assert(deliveredGit);
  assert.deepEqual(f.gitState('integration-git-after-release'), deliveredGit);
}

export const workCases: {
  id: string; covers: string[]; observations?: { case: string; observation: string }[]; run: (f: InstalledFixture) => Promise<void>;
}[] = [
  { id: 'goal-redirection-reopen', covers: ['T-A30'], run: goalRedirectionReopen, observations: [
    { case: 'T-A79', observation: 'Sourced redirection, successor plan ownership, resumed provider inputs, and terminal board verified by scripted Main.' },
  ] },
  { id: 'selective-goal-conditions', covers: ['T-A31'], run: selectiveGoalConditions },
  { id: 'handoff-report-and-final-batch', covers: ['T-A33'], run: reportAndFinalBatch },
  { id: 'handoff-draft-selection', covers: ['T-A34'], run: draftSelection },
  { id: 'unlisted-move-and-generated', covers: ['T-A35', 'T-A36'], run: unlistedMoveAndGenerated },
  { id: 'managed-path-boundaries', covers: ['T-A37'], run: managedPathBoundaries },
  { id: 'three-person-integration', covers: ['T-A32', 'T-A43'], run: threePersonIntegration },
];
