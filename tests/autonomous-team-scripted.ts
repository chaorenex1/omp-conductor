import { strict as assert } from 'node:assert';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertInstructions, stoppedBoard, type InstalledFixture } from './autonomous-team-evidence.ts';
import { liveRpc } from './autonomous-team-rpc.ts';
import { call, edit, json, original, read, rpc, shell, x, y, type Driver, type Json, type Step, type ToolResult, type Turn } from './p0-driver.ts';
import { arrived, assertFiles, board, dispatch, finished, handoff, launch, marked, native, object, project, rejected, reportOnly,
  result, rows, run, scripted, snapshot, string, unchangedGit, wait, type Script } from './p1-live-driver.ts';

export const fixturePrompt = (goal: string) => `P0-fixture-command: ${goal}`;
export const sharedContext = 'Shared fixture contract: verify exact bytes before reporting and do not touch Git in a mounted view.';
const goal = fixturePrompt('Verify the prepared login fixture and update its request and response, without using Git to commit.');
const update = 'Keep the existing no-commit restriction. Add an independent report about src/outside.txt.';
const request = 'request=verified-native\nresponse=old\n';
const response = 'response=verified-native\n';
export const nativeBatch = (label: string, entries: readonly (readonly [string, string])[], context = sharedContext) =>
  dispatch(label, entries.map(([name, task]) => ({ actor: name, name, task, solutionSpace: 'Use ordinary tools in your mounted view.' })), context);
export const lead = (label = 'native-coordinator', name = 'ConductorFixture') =>
  launch(name, 'Coordinate the fixture using its original Main request.', label, 'Use the real project root for Git.');
export const makeGroup = (name: string, memberNames: string[] = []) =>
  call('group', { action: 'create', name, memberNames }, `group-${name}`);
export const report = (state: 'not_committed' | 'blocked' | 'no_change' | 'committed', commit?: string) =>
  call('supervise', { action: 'report', summary: 'Observed checked fixture conclusions.', next: 'No automatic Git action.',
    evidence: ['Fixture observations are preserved independently.'], git: { state, ...(commit && { commit }) } }, `report-${state}`);

export function* initPlan(actor: string, text: string) {
  const plan = object((yield* run(call('team_todo', { op: 'init', list: [{ phase: 'Fixture', items: [text] }] }, `${actor}-plan`))).plan);
  const item = object(rows(rows(plan.list)[0]?.items)[0]);
  return { plan: object((yield* run(call('team_todo', { op: 'start', itemId: item.itemId, revision: plan.revision }, `${actor}-start`))).plan), itemId: item.itemId };
}
export function* finishPlan(actor: string, p: { plan: Json; itemId: unknown }) {
  yield* run(call('team_todo', { op: 'done', itemId: p.itemId, revision: p.plan.revision }, `${actor}-done`));
}

export function* initializeGoal(f: InstalledFixture, text: string, constraints: string[] = []) {
  const baseline = yield* snapshot(f, project('baseline', {}, 'initial-baseline'));
  const startup = yield* snapshot(f, project('view', {}, 'startup-user-text'));
  assert.equal(startup.original, text);
  const created = yield* snapshot(f, project('create', { text: string(startup.original), source: 'startup', constraints }, 'goal-created'));
  assert.equal(created.original, text);
  return { baseline, revision: object(created.goalPlan).revision };
}

export function actorInput(f: InstalledFixture, turn: Turn) {
  const role = f.plain ? 'Plain' : turn.actor === 'Main' || turn.actor === 'Coordinator' ? turn.actor : 'Expert';
  f.evidence.model({ source: 'fixed-input', boundary: 'provider-request', role, actor: turn.actor, turn: turn.index,
    placement: f.workerThreads > 0 ? 'worker-configured' : 'direct', system: turn.wire.instructions, user: turn.text, tools: turn.wire.functions });
  if (turn.index > 0 || f.plain && turn.actor === 'Main') return;
  assertInstructions(f, role, turn.wire.instructions);
  assert(!turn.tools.some(tool => ['goal', 'git_commit', 'workspace_writeback'].includes(tool)), `${role} exposed a retired tool`);
  if (role === 'Expert') {
    assert(turn.tools.includes('project') && turn.tools.includes('handoff') && turn.tools.includes('team_todo'));
    assert(!turn.tools.includes('ticket') && !turn.tools.includes('group'));
    assert.doesNotMatch(turn.text, /(?:^|\n)\s*\{"ticket":/);
  }
  if (role === 'Coordinator') assert(turn.tools.includes('task') && turn.tools.includes('wait') && turn.tools.includes('bash'));
}

export function groupRoot(state: Json, groupId: string) {
  return string(rows(state.groups).find(g => g.groupId === groupId)?.cwd);
}
export function expertRow(state: Json, name: string) {
  return object(rows(object(state.members).experts).find(entry => entry.member === name));
}

export function assertPublished(receipt: Json, paths: string[]) {
  assert.equal(receipt.disposition, 'published', JSON.stringify(receipt));
  assert.deepEqual(rowsPaths(receipt.paths), paths.toSorted());
  string(receipt.batchId);
}
const rowsPaths = (value: unknown) => {
  assert(Array.isArray(value) && value.every(p => typeof p === 'string'));
  return (value as string[]).toSorted();
};

export function* nativeDenial(initial: string, reason: RegExp, label: string): Generator<Step, void, ToolResult> {
  let actual = initial;
  for (let i = 0; i < 5 && !reason.test(actual); i++) actual += (yield wait(`${label}-wait-${i}`)).text;
  assert.match(actual, reason, `${label}: native receipt did not supply the reason`);
}

export function* inspectNative(path: string, label: string, expected: string) {
  const result = yield* native(marked(read(path), label));
  assert(result.includes(expected.trim()), `${label}: ${result}`);
}

export async function fixedTicketless(f: InstalledFixture) {
  const before = f.gitState('fixed-before-handoff');
  const d: Driver = scripted(f, {
    async *Main() {
      yield* native(lead());
      await arrived(d, 'second-expert-visible');
      const duplicate = yield lead('duplicate-coordinator', 'NeverSecondLeader');
      yield* nativeDenial(duplicate.text, /current coordinator|already starting|already running/i, 'duplicate-coordinator');
      await finished(d, 'Coordinator');
      yield* native(wait('main-native-wait'));
    },
    async *Coordinator() {
      const plan = yield* initPlan('lead', 'Verify two independent handoffs and observe their worktree effects.');
      const { revision } = yield* initializeGoal(f, goal, ['Do not create a Git commit.']);
      yield* run(makeGroup('OtherView', ['Verifier']));
      yield* native(nativeBatch('native-two-expert-batch', [
        ['Writer', 'Write the checked request and response in two batches.'],
        ['Verifier', 'Independently verify the request in another view.'],
      ]));
      await arrived(d, 'writer-mount');
      await arrived(d, 'second-expert-visible');
      const active = yield* snapshot(f, board('ticketless-active'));
      const writer = expertRow(active, 'Writer'), verifier = expertRow(active, 'Verifier');
      assert.notEqual(writer.groupId, verifier.groupId);
      assert.notEqual(writer.cwd, verifier.cwd);
      assert.notEqual(writer.attemptId, verifier.attemptId);
      assert.deepEqual(active.tickets, []);
      await arrived(d, 'partial-ready');
      assertFiles(f, 'real-after-ready', f.cwd, { [x]: request, [y]: 'other\n' });
      assertFiles(f, 'other-view-after-ready', string(verifier.cwd), { [x]: request, [y]: 'other\n' });
      assertFiles(f, 'private-remaining-draft', string(writer.cwd), { [x]: request, [y]: response });
      unchangedGit(f, 'ready-did-not-change-index-or-ref', before);
      yield* run(project('view', {}, 'partial-observed'));
      await arrived(d, 'remaining-submit');
      assertFiles(f, 'real-after-submit', f.cwd, { [x]: request, [y]: response });
      assertFiles(f, 'other-view-after-submit', string(verifier.cwd), { [x]: request, [y]: response });
      unchangedGit(f, 'submit-did-not-change-index-or-ref', before);
      yield* run(project('complete', { revision }, 'fixed-goal-completed'));
      yield* run(report('not_committed'));
      yield* finishPlan('lead', plan);
      await finished(d, 'Writer');
      await finished(d, 'Verifier');
      let drained = yield* native(wait('coordinator-native-wait'));
      if (drained.includes('## Still Running')) drained = yield* native(wait('coordinator-final-native-wait'));
      assert.doesNotMatch(drained, /## Still Running/, 'Both native jobs must be terminal before coordinator release');
      const state = yield* snapshot(f, board('ticketless-after-handoffs'));
      assert.deepEqual(state.tickets, []);
      assert.equal(rows(state.executions).length, 2);
      assert.equal(rows(state.handoffs).filter(h => Array.isArray(h.paths) && h.paths.length).length, 2);
      assert.equal(object(state.completion).revision, revision);
      assert.equal(object(state.reportedGit).state, 'not_committed');
    },
    async *Writer() {
      const plan = yield* initPlan('writer', 'Modify and verify the request and response fixtures.');
      yield* inspectNative(x, 'writer-mount', original);
      await arrived(d, 'ticketless-active');
      yield* inspectNative(y, 'writer-observes-private-response-input', 'other');
      yield* native(marked(edit(x, 'request=old', 'request=verified-native'), 'edit-request'));
      yield* native(marked(edit(y, 'other', response.trim()), 'edit-response'));
      yield* inspectNative(x, 'verify-request', request);
      const partial = handoff('partial-ready', 'ready', { paths: [x] });
      const applied = yield* run(partial);
      assertPublished(applied, [x]);
      const replay = yield* run(marked(partial, 'partial-ready-replayed'));
      assert.equal(replay.batchId, applied.batchId);
      assert.equal(replay.attemptId, applied.attemptId);
      assert.equal(replay.mainRev, applied.mainRev);
      await arrived(d, 'partial-observed');
      yield* inspectNative(y, 'verify-response', response);
      yield* finishPlan('writer', plan);
      assertPublished(yield* run(handoff('remaining-submit', 'submit', { paths: [y] })), [y]);
    },
    async *Verifier() {
      const plan = yield* initPlan('verifier', 'Independently verify both real handoffs in my view.');
      yield* inspectNative(x, 'second-expert-visible', original);
      await arrived(d, 'remaining-submit');
      yield* inspectNative(x, 'verify-published-request', request);
      yield* inspectNative(y, 'verify-published-response', response);
      yield* finishPlan('verifier', plan);
      yield* run(handoff('verified-independent-report', 'submit'));
    },
  }, turn => {
    actorInput(f, turn);
    if (turn.index === 0 && ['Writer', 'Verifier'].includes(turn.actor)) {
      assert(turn.wire.instructions.join('\n').includes(sharedContext));
      assert(turn.text.includes(`P0Actor_${turn.actor}:`));
      assert(!turn.text.includes(`P0Actor_${turn.actor === 'Writer' ? 'Verifier' : 'Writer'}:`));
    }
  });
  try { await rpc(d, goal); } finally { d.stop(); }
  unchangedGit(f, 'unchanged-after-normal-exit', before);
  const old = stoppedBoard(f, 'ticketless-owner-before-reopen');
  f.evidence.note('native-owner-before-reopen', { runEpoch: old.workspace.runEpoch,
    coordinator: old.workspace.coordinator, provider: old.workspace.provider, recovery: old.workspace.recovery });
  const completion = rows(old.board.goalCompletions);
  assert.equal(completion.length, 1);
  assert.equal(completion[0]?.revision, 1);
  assert.equal(old.board.closed, true, `Native release did not archive the completed goal; previous owner: ${JSON.stringify(old.workspace.coordinator)}`);
  const priorAttempt = string(old.executions.find(row => row.name === 'Writer')?.attempts.at(-1)?.attemptId);
  const nextGoal = fixturePrompt('Start a separate read-only check of the landed files, without making a Git commit.');
  const reopened: Driver = scripted(f, {
    async *Main() {
      const archived = yield* snapshot(f, board('archived-goal-before-fresh-dispatch'));
      assert.equal(archived.closed, true);
      assert.equal(object(archived.workspace).goalId, old.workspace.goalId);
      assert.equal(object(archived.completion).revision, 1);
      assert.equal(object(archived.reportedGit).state, 'not_committed');
      yield* native(lead('fresh-goal-no-automatic-git', 'ReopenFixture'));
      const completed = yield* native(wait('wait-fresh-coordinator'));
      assert(reopened.completed.has('Coordinator'), `Native successor coordinator did not complete: ${completed}`);
    },
    async *Coordinator() {
      const startup = yield* run(project('view', {}, 'fresh-goal-source'));
      assert.equal(startup.original, nextGoal);
      const state = yield* snapshot(f, board('fresh-goal-no-automatic-git'));
      assert.notEqual(object(state.workspace).goalId, old.workspace.goalId);
      assert.equal(state.reportedGit, undefined);
      assert.deepEqual(state.executions, []);
      yield* native(nativeBatch('reuse-member-name-without-old-authority', [['Writer', 'Check the existing result as a new observer.']]));
      const completed = yield* native(wait('wait-new-same-name-member'));
      assert(reopened.completed.has('Writer'), `Native successor expert did not complete: ${completed}`);
    },
    async *Writer() {
      const view = yield* run(call('team_todo', { op: 'view' }, 'same-name-does-not-inherit-old-plan'));
      assert.deepEqual(view.plans, []);
      yield* inspectNative(x, 'fresh-observer-verifies-prior-request', request);
      yield* inspectNative(y, 'fresh-observer-verifies-prior-response', response);
      const result = yield* run(handoff('same-name-new-report', 'submit', { opKey: 'partial-ready' }));
      assert.equal(result.disposition, 'no_change');
      assert.notEqual(result.attemptId, priorAttempt, 'A new session consumed the old author’s receipt');
    },
  }, turn => actorInput(f, turn));
  try { await rpc(reopened, nextGoal); } finally { reopened.stop(); }
  unchangedGit(f, 'unchanged-after-reopen', before);
  assertFiles(f, 'reopen-preserves-worktree-result', f.cwd, { [x]: request, [y]: response });
  const after = stoppedBoard(f, 'fixed-after-reopen');
  assert.notEqual(after.workspace.goalId, old.workspace.goalId);
  assert.deepEqual(after.board.goalCompletions ?? [], []);
}

export async function recordIsolation(f: InstalledFixture) {
  const before = f.gitState('before-record-mutations');
  const d: Driver = scripted(f, {
    async *Main() {
      yield* native(lead());
      let completion = yield* native(wait('wait-for-record-test'));
      if (completion.includes('## Still Running')) {
        await d.until('record coordinator finished its evidence checks', () => d.completed.has('Coordinator') || undefined, 25_000);
        completion = yield* native(wait('wait-for-record-coordinator-terminal-result'));
      }
      assert.match(completion, /<task-result id="ConductorFixture"[^>]*status="completed"/, completion);
      assert.match(completion, /P0 finished Coordinator/);
    },
    async *Coordinator() {
      const { revision } = yield* initializeGoal(f, goal);
      const rec = (name: string, extra: Json = {}, status = 'pending') => call('ticket', { action: 'create', status,
        spec: { name, title: name, brief: `Record only: ${name}`, ...extra } }, `ticket-${name}`);
      const dependency = yield* run(rec('UnmetDependency'));
      const record = yield* run(rec('Writer', { depends: [dependency.id] }, 'blocked'));
      yield* native(nativeBatch('records-do-not-gate-start', [['Writer', 'Write the fixture despite the display record.'], ['Late', 'Read the fixture before a record exists.']]));
      await arrived(d, 'writer-record-work');
      await arrived(d, 'late-record-work');
      const state = yield* snapshot(f, board('record-running-identities'));
      const writer = expertRow(state, 'Writer');
      const late = expertRow(state, 'Late');
      assert.notEqual(writer.attemptId, late.attemptId);
      yield* run(rec('Late', { executionIds: [late.executionId], attemptIds: [late.attemptId] }));
      const revised = yield* run(call('ticket', { action: 'revise', id: record.id, expectedRecordRev: object(record.ticket).recordRev,
        spec: { assignee: 'NotTheWriter', executionIds: [writer.executionId], attemptIds: [writer.attemptId] } }, 'record-reassigned'));
      const markedDone = yield* run(call('ticket', { action: 'status', id: record.id, expectedRecordRev: object(revised.ticket).recordRev,
        status: 'completed' }, 'record-mislabelled-completed'));
      yield* run(call('ticket', { action: 'cancel', id: record.id, expectedRecordRev: object(markedDone.ticket).recordRev,
        reason: 'Coordinator record withdrawn, not the OMP task.' }, 'record-cancelled'));
      const after = yield* snapshot(f, board('record-mutations-do-not-change-attempt'));
      assert.deepEqual(expertRow(after, 'Writer'), writer);
      assert.deepEqual(expertRow(after, 'Late'), late);
      assert.deepEqual(after.plans, state.plans);
      await finished(d, 'Writer');
      const landed = result(d, 'record-writer-submit');
      assertPublished(landed, [x]);
      assert.equal(landed.attemptId, writer.attemptId);
      assertFiles(f, 'records-do-not-change-author-or-writeback', f.cwd, { [x]: request });
      yield* run(project('complete', { revision }));
      await finished(d, 'Late');
      let drained = yield* native(wait('wait-for-record-experts'));
      if (drained.includes('## Still Running')) drained = yield* native(wait('wait-for-last-record-expert'));
      assert.doesNotMatch(drained, /## Still Running/);
      const closed = yield* snapshot(f, board('records-separate-from-attempts'));
      assert.equal(rows(closed.executions).length, 2);
      assert(rows(closed.tickets).some(t => t.name === 'UnmetDependency' && t.recordStatus === 'pending'));
      assert(rows(closed.handoffs).some(h => h.attemptId === writer.attemptId));
    },
    async *Writer() {
      const plan = yield* initPlan('record-writer', 'Do the real writing independent of ticket status.');
      yield* inspectNative(x, 'writer-observes-record-input', original);
      yield* native(marked(edit(x, 'request=old', 'request=verified-native'), 'writer-record-work'));
      await arrived(d, 'record-mutations-do-not-change-attempt');
      yield* finishPlan('record-writer', plan);
      assertPublished(yield* run(handoff('record-writer-submit', 'submit', { paths: [x] })), [x]);
    },
    async *Late() {
      yield* inspectNative(x, 'late-record-work', 'response=old');
      await arrived(d, 'record-mutations-do-not-change-attempt');
      const record = json(d.need('ticket-Late').text);
      const mutation = yield call('ticket', { action: 'status', id: record.id, expectedRecordRev: object(record.ticket).recordRev,
        status: 'completed' }, 'expert-cannot-mutate-ticket');
      rejected(mutation, /not found|not enabled|not available|only.*coordinator|unknown tool/i);
      // Do not contend for the same group fence with Writer's file handoff.
      await finished(d, 'Writer');
      assert.equal((yield* run(handoff('late-report', 'submit'))).disposition, 'no_change');
    },
  }, turn => actorInput(f, turn));
  d.allowUnlisted = (step, turn) => step.name === 'ticket' && step.label === 'expert-cannot-mutate-ticket' && turn.actor === 'Late';
  try { await rpc(d, goal); } finally { d.stop(); }
  unchangedGit(f, 'record-exit-did-not-commit', before);
}

export async function goalHistory(f: InstalledFixture) {
  const before = f.gitState('before-goal-metadata');
  const release = Promise.withResolvers<void>();
  const d: Driver = scripted(f, {
    async *Main() { yield* native(lead()); await finished(d, 'Coordinator'); yield* native(wait('main-goal-wait')); },
    async *Coordinator() {
      const restriction = 'Do not use Git to commit.';
      const { baseline, revision } = yield* initializeGoal(f, goal, [restriction]);
      writeFileSync(join(f.cwd, 'user.txt'), 'externally changed after startup\n');
      assert.deepEqual(yield* snapshot(f, project('baseline', {}, 'baseline-remains-startup')), baseline);
      const completed = yield* snapshot(f, project('complete', { revision }, 'complete-v1'));
      const again = yield* snapshot(f, project('complete', { revision }, 'complete-v1-replay'));
      assert.deepEqual(again.completion, completed.completion);
      release.resolve();
      let feedback: Json | undefined;
      for (let n = 0; !feedback && n < 8; n++) {
        const state = yield* snapshot(f, board(`goal-direction-${n}`));
        feedback = rows(state.feedback ?? []).find(row => row.intent === 'direction' && row.text === update);
      }
      assert(feedback, 'No actual user direction reached the coordinator.');
      const parameters = { revision, source: `feedback:${feedback.feedbackId}`, text: update };
      const next = yield* snapshot(f, project('update', parameters, 'goal-v2-sourced'));
      assert.equal(next.completion, undefined);
      assert.deepEqual(object(next.goalPlan).constraints, [restriction]);
      rejected(yield project('update', parameters, 'stale-project-update'), /stale|revision/i);
      rejected(yield project('finish', {}, 'retired-project-action'), /action|invalid/i);
      rejected(yield call('group', { action: 'resolve' }, 'retired-group-action'), /action|invalid/i);
      rejected(yield call('board_query', { action: 'git_diff' }, 'board-does-not-query-git'), /action|invalid/i);
      yield* native(nativeBatch('read-new-goal-history', [['Reader', 'Read the original and current goal versions.']]));
      await finished(d, 'Reader');
      yield* native(wait('wait-for-history-reader'));
    },
    async *Reader() {
      const current = yield* run(project('view', {}, 'expert-project-view'));
      assert.equal(current.goal, update);
      assert.equal(current.historicalOriginal, goal);
      assert.equal(current.original, undefined);
      const historical = yield* run(project('history', {}, 'expert-project-history'));
      assert.equal(historical.historicalOriginal, goal);
      assert.equal(historical.original, undefined);
      const history = rows(historical.history);
      assert.deepEqual(history.map(v => object(v.source).text), [goal, update]);
      assert.equal(object(history[0]?.completion).revision, 1);
      assert.equal(history[1]?.completion, undefined);
      rejected(yield project('complete', { revision: 2 }, 'expert-cannot-complete'), /action|invalid|expert|permission/i);
      yield* run(handoff('expert-history-report', 'submit'));
    },
  }, turn => actorInput(f, turn));
  let sent: Promise<void> | undefined;
  try {
    await liveRpc(f, f.evidence, goal, { deadline: 70_000, onStart(_steer, command) {
      sent = release.promise.then(() => command(`/feedback ${update}`));
      void sent.catch(error => d.fail(error));
    } });
    await sent;
    if (d.failure) throw d.failure;
  } finally { d.stop(); }
  unchangedGit(f, 'goal-metadata-never-changed-index-or-ref', before);
  assertFiles(f, 'external-user-bytes-not-overwritten-by-goal-actions', f.cwd, { 'user.txt': 'externally changed after startup\n', [x]: original });
}

// Fault-only shim: instrument the real installed launcher without modifying its files.
export function installNativeFaultPreload(f: InstalledFixture, preload: string) {
  const priorOverride = f.launcherOverride;
  const launcher = priorOverride ?? f.evidence.launcher;
  const shim = join(f.dir, 'native-fault-launch.mjs');
  const evidence = join(f.evidence.dir, 'fault-launch-argv.jsonl');
  writeFileSync(shim, `
import { appendFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
const childProcess = createRequire(import.meta.url)('node:child_process');
const spawn = childProcess.spawn;
childProcess.spawn = (command, args, options) => {
  if (command !== 'bun') return spawn(command, args, options);
  const instrumented = ['--preload', ${JSON.stringify(preload)}, ...args];
  appendFileSync(${JSON.stringify(evidence)}, JSON.stringify({ command, args: instrumented }) + '\\n');
  return spawn(command, instrumented, options);
};
syncBuiltinESMExports();
process.argv[1] = ${JSON.stringify(launcher)};
// Load the runtime-selected installed entry only after observing its spawn binding.
await import(${JSON.stringify(pathToFileURL(launcher).href)});
`);
  f.launcherOverride = shim;
  return () => { f.launcherOverride = priorOverride; };
}

export async function callbackReceiveGap(f: InstalledFixture) {
  const before = f.gitState('before-native-result-gap');
  const receipt = join(f.evidence.dir, 'native-received-callbacks.jsonl');
  let heldPid: number | undefined;
  const reconnect = Promise.withResolvers<void>();
  const releaseSlots = Promise.withResolvers<void>();
  // OMP's default pool sends work to a Worker only under concurrent load.
  const slots = f.workerThreads ? Array.from({ length: 8 }, (_, i) => `ReceiveSlot${i + 1}`) : [];
  const d: Driver = scripted(f, {
    async *Main() {
      yield* native(lead());
      let completion = yield* native(wait('callback-gap-main-wait'));
      if (completion.includes('## Still Running')) {
        await d.until('callback-gap coordinator conclusion', () => d.completed.has('Coordinator') || undefined, 15_000);
        completion = yield* native(wait('callback-gap-final-main-wait'));
      }
      assert.match(completion, /P0 finished Coordinator/);
    },
    async *Coordinator() {
      yield* initializeGoal(f, goal);
      if (slots.length) {
        yield* run(makeGroup('WorkerLoad', slots));
        yield* native(nativeBatch('occupy-native-worker-slots', slots.map(slot => [slot, 'Read the fixture and await completion of the callback check.'])));
        await Promise.all(slots.map(slot => arrived(d, `${slot}-read`)));
      }
      yield* native(nativeBatch('native-original-callback-request', [['ReplayObserver', 'Read the input and report once.']]));
      const pid = await d.until('installed native callback reached the receive-gap gate', () => heldPid, 12_000);
      const current = yield* snapshot(f, board('actual-board-while-receiver-is-detached'));
      const executions = rows(current.executions);
      assert.equal(executions.length, slots.length + 1);
      const observer = object(executions.find(row => row.name === 'ReplayObserver'));
      const history = rows(observer.history);
      assert.equal(history.length, 1);
      const firstAttempt = history[0]?.attemptId;
      assert.equal(rows(current.handoffs).filter(row => row.attemptId === firstAttempt).length, 1);
      f.evidence.note('observed-durable-execution-while-native-result-held', { pid, firstAttempt });
      reconnect.resolve();
      const result = yield* native(wait('native-result-after-reconnect'));
      assert.match(result, /ReplayObserver/);
      const settled = yield* snapshot(f, board('board-after-same-item-replay'));
      assert.deepEqual(settled.executions, current.executions, 'The repeated native callback allocated duplicate execution or plan ownership');
      releaseSlots.resolve();
      if (slots.length) {
        await Promise.all(slots.map(slot => finished(d, slot)));
        let completion = '';
        for (const slot of slots) {
          completion = yield* native(wait(`${slot}-native-wait`));
          if (!completion.includes('## Still Running')) break;
        }
        assert.doesNotMatch(completion, /## Still Running/);
      }
    },
    async *ReplayObserver() {
      const plan = yield* initPlan('callback-observer', 'Read tracked fixture bytes once.');
      yield* inspectNative(x, 'native-callback-observer-read', original);
      yield* finishPlan('callback-observer', plan);
      reportOnly(yield* run(handoff('native-callback-observer-handoff', 'submit')));
    },
    ...Object.fromEntries(slots.map((slot, index) => [slot, async function* (): Script {
      yield* inspectNative(x, `${slot}-read`, original);
      await releaseSlots.promise;
      if (index > 0) await finished(d, slots[index - 1]!);
      reportOnly(yield* run(handoff(`${slot}-report`, 'submit')));
    }])),
  }, turn => actorInput(f, turn));
  const restoreLauncher = installNativeFaultPreload(f, join(import.meta.dir, 'autonomous-route-replay.ts'));
  Object.assign(f.env, {
    CONDUCTOR_ACCEPTANCE_ROUTE_MODULE: join(f.packageRoot, 'src', 'host', 'route.ts'),
    CONDUCTOR_ACCEPTANCE_ROUTE_RECEIPT: receipt,
    CONDUCTOR_ACCEPTANCE_ROUTE_GATE: new URL('/hold', d.server.url).href,
  });
  d.hold = async pid => {
    assert.equal(heldPid, undefined, 'Only one native result may reach the callback gate');
    heldPid = pid;
    f.evidence.note('installed-callback-receive-gate-entered', { pid });
    d.signal();
    await reconnect.promise;
    return new Response(null, { status: 200 });
  };
  try { await rpc(d, goal); }
  finally {
    reconnect.resolve();
    releaseSlots.resolve();
    d.stop();
    restoreLauncher();
    for (const key of ['CONDUCTOR_ACCEPTANCE_ROUTE_MODULE', 'CONDUCTOR_ACCEPTANCE_ROUTE_RECEIPT', 'CONDUCTOR_ACCEPTANCE_ROUTE_GATE']) delete f.env[key];
  }
  const observed = readFileSync(receipt, 'utf8').trim().split('\n').map(json);
  assert.deepEqual(observed.map(row => row.event), [
    ...(slots.length ? ['native-worker-item-entered'] : []),
    'native-result-held-before-receiver', 'same-native-item-replayed-after-receive-gap', 'stale-native-item-after-parent-retired',
  ]);
  assert(observed.slice(-2).every(row => row.denied === true));
  if (slots.length) {
    const worker = object(observed[0]), callback = object(observed[1]);
    assert(Number.isSafeInteger(worker.threadId) && Number(worker.threadId) > 0);
    for (const key of ['member', 'itemIndex', 'callId']) assert.equal(worker[key], callback[key]);
  }
  assert.deepEqual(f.gitState('native-replay-never-commits'), before);
}

export async function stockNative(f: InstalledFixture) {
  f.plain = true;
  const config = join(f.profile, 'config.yml');
  const settings = json(readFileSync(config, 'utf8'));
  writeFileSync(config, JSON.stringify({ ...settings, task: { ...object(settings.task), batch: true, steps: false } }));
  const before = f.gitState('native-omp-control-before');
  const d: Driver = scripted(f, {
    async *Main() {
      assert.doesNotMatch(yield* native(nativeBatch('stock-native-task', [['Stock', 'Read the fixture without Conductor.']])), /unknown tool|invalid task/i);
      await finished(d, 'Stock');
      yield* native(wait('stock-native-wait'));
    },
    async *Stock() { yield* inspectNative(x, 'stock-native-read', original); },
  }, turn => {
    actorInput(f, turn);
    assert(!turn.tools.some(tool => ['board', 'ticket', 'team_todo', 'handoff', 'project'].includes(tool)));
  });
  try { await rpc(d, fixturePrompt('Use ordinary OMP to inspect a disposable repository.')); } finally { d.stop(); }
  assert.deepEqual(f.gitState('native-omp-control-after'), before);
}

export async function noInitApproval(f: InstalledFixture) {
  const before = f.gitState('before-unapproved-initialization');
  assert.equal(before.head, null);
  const d: Driver = scripted(f, {
    async *Main() { yield* native(lead()); await finished(d, 'Coordinator'); yield* native(wait('wait-unapproved')); },
    async *Coordinator() {
      const { baseline, revision } = yield* initializeGoal(f, goal);
      assert.equal(baseline.state, 'initialization_required');
      string(object(baseline.initialization).digest);
      rejected(yield marked(shell('git status --short'), 'no-repository-status'), /startup Git baseline|initialization needs explicit approval/i);
      yield* run(project('complete', { revision }, 'unapproved-project-completion'));
      yield* run(report('blocked'));
      const state = yield* snapshot(f, board('completed-goal-blocked-git'));
      assert.equal(object(state.completion).revision, revision);
      assert.equal(object(state.reportedGit).state, 'blocked');
    },
  }, turn => actorInput(f, turn));
  try { await rpc(d, goal); } finally { d.stop(); }
  assert.deepEqual(f.gitState('after-unapproved-initialization'), before);
}
