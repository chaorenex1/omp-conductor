import { strict as assert } from 'node:assert';
import { closeSync, existsSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { liveRpc, type UserCommand } from './autonomous-team-rpc.ts';
import { readSavedBoard, stoppedBoard, type InstalledFixture } from './autonomous-team-evidence.ts';
import { actorInput, finishPlan, fixturePrompt, initializeGoal, initPlan, inspectNative, installNativeFaultPreload, lead, makeGroup, nativeBatch, report } from './autonomous-team-scripted.ts';
import { call, edit, json, original, shell, terminal, write, x, type Driver, type Json } from './p0-driver.ts';
import { arrived, assertFiles, board, finished, handoff, marked, native, object, project, rejected, reportOnly, rows, run,
  scripted, sessionEnd, snapshot, string, unchangedGit, wait } from './p1-live-driver.ts';

export async function cancelNativePreparation(f: InstalledFixture, lastWaiter: boolean) {
  const goal = fixturePrompt('Cancel only the specified native jobs and leave all project files unchanged. Do not create a Git commit.');
  const before = f.gitState('before-native-preparation');
  const opens = join(f.evidence.dir, 'provider-open-responses.jsonl');
  const opened = Promise.withResolvers<Json>();
  const releaseOpen = Promise.withResolvers<void>();
  const submitted = Promise.withResolvers<{ firstId: string; groupId: string; goalId: string; reportId: number }>();
  const accepted = new Map<string, { id: string; generation: unknown }>();
  const mainChecked = Promise.withResolvers<void>();
  const releaseModel = Promise.withResolvers<void>();
  let mountedHandle: number | undefined;
  const preparation = (state: Json, name: string) => object(rows(object(state.jobActivity).items).find(row => row.name === name));
  const cancel = (id: string, label: string) => marked(write(`proc://${id}/kill`, ''), label);
  function* cancelOwned(id: string, label: string) {
    const receipt = yield* native(cancel(id, label));
    assert(receipt.includes(`Cancelled background job ${id}.`) || receipt.includes(`Cancellation requested for background job ${id};`), receipt);
  }
  const d: Driver = scripted(f, {
    async *Main() {
      yield* native(lead());
      const { firstId, groupId, goalId, reportId } = await submitted.promise;
      rejected(yield cancel(firstId, 'main-cannot-cancel-coordinator-job'), /job|ownership|authorized|mounted view/i);
      const recovery = yield* snapshot(f, board('main-sees-two-recovery-waiters', { action: 'recovery', groupId }));
      const branch = object(rows(recovery.branches).find(row => row.groupId === groupId));
      assert.equal(object(branch.resources).restoreWaiters, 2);
      const oversight = yield* snapshot(f, call('supervise', { action: 'inspect', goalId, reportId }, 'main-verifies-accepted-not-admitted'));
      assert.equal(oversight.totalExecutions, 0);
      const counts = object(object(oversight.jobActivity).counts);
      assert.equal(counts.preparing, 2);
      assert.equal(counts.admitted, 0);
      mainChecked.resolve();
      await finished(d, 'Coordinator');
      yield* native(wait('main-waits-for-coordinator'));
    },
    async *Coordinator() {
      yield* initializeGoal(f, goal, ['Do not create a Git commit.']);
      yield* run(makeGroup('SharedPrepare', ['FirstWaiter', 'LastWaiter']));
      const spawn = yield* native(nativeBatch('native-two-member-prepare', [
        ['FirstWaiter', 'Wait for the shared mount. Do not write any files.'],
        ['LastWaiter', 'Read the tracked fixture after the shared mount is confirmed. Do not write any files.'],
      ]));
      const acceptedIds = new Map(Array.from(spawn.matchAll(/`([^`]+)` \(job `([^`]+)`\)/g), match => [match[1], match[2]]));
      assert.equal(acceptedIds.size, 2, spawn);
      const view = await opened.promise;
      assertFiles(f, 'native-view-exists-before-host-confirmation', string(view.cwd), { [x]: original });
      const pending = yield* snapshot(f, board('accepted-but-no-expert-has-entered'));
      assert.deepEqual(rows(pending.executions), []);
      assert.deepEqual(rows(pending.tickets), []);
      const pendingCounts = object(object(pending.jobActivity).counts);
      assert.equal(pendingCounts.preparing, 2);
      assert.equal(pendingCounts.admitted, 0);
      const jobs = ['FirstWaiter', 'LastWaiter'].map(name => {
        const row = preparation(pending, name);
        assert.equal(row.phase, 'preparing');
        assert.equal(row.admittedAt, undefined);
        assert.equal(row.group, view.groupId);
        const native = object(row.native);
        assert.equal(native.id, acceptedIds.get(string(row.member)));
        assert.equal(native.ownerId, 'ConductorFixture');
        assert.equal(native.status, 'running');
        assert(Number.isSafeInteger(native.generation));
        const fact = { id: string(native.id), generation: native.generation };
        accepted.set(name, fact);
        return fact;
      });
      const [first, last] = jobs;
      assert(first && last);
      f.evidence.note('accepted-native-jobs', { call: d.need('native-two-member-prepare').id, jobs });
      const supervision = yield* run(report('not_committed'));
      const recordedReport = object(supervision.report);
      assert(typeof recordedReport.id === 'number', 'The coordinator did not issue a named supervision report');
      assert.deepEqual(object(object(recordedReport.jobActivity).counts), pendingCounts);
      submitted.resolve({ firstId: first.id, groupId: string(view.groupId), goalId: string(supervision.goalId), reportId: recordedReport.id });
      await mainChecked.promise;
      for (const [suffix, path] of [
        ['query', `proc://${first.id}/kill?alias=1`],
        ['trailing-slash', `proc://${first.id}/kill/`],
        ['case', `PROC://${first.id}/kill`],
        ['hash', `proc://${first.id}/kill#discarded`],
      ] as const) {
        rejected(yield marked(write(path, ''), `malformed-proc-${suffix}`), /proc|job|authorized|mounted view/i);
      }
      rejected(yield marked(write(`proc://${first.id}/kill`, 'not empty'), 'proc-requires-empty-content'),
        /proc|job|control|authorized|mounted view|empty/i);
      rejected(yield marked(write(x, 'ordinary write must fail'), 'ordinary-write-before-cancel'), /mounted view/i);
      yield* cancelOwned(first.id, 'cancel-first-shared-waiter');
      const stillWaiting = yield* snapshot(f, board('first-cancelled-other-waiter-still-pending'));
      const firstStopped = preparation(stillWaiting, 'FirstWaiter');
      assert.equal(firstStopped.admittedAt, undefined);
      assert.equal(object(firstStopped.native).generation, first.generation);
      assert.equal(object(firstStopped.native).status, 'cancelled');
      assert.equal(preparation(stillWaiting, 'LastWaiter').phase, 'preparing');
      assert.equal(object(preparation(stillWaiting, 'LastWaiter').native).status, 'running');
      assert.deepEqual(rows(stillWaiting.executions), []);
      rejected(yield marked(write(x, 'ordinary write must still fail'), 'ordinary-write-after-cancel'), /mounted view/i);
      if (lastWaiter) {
        yield* cancelOwned(last.id, 'cancel-last-shared-waiter');
        const cleaning = yield* snapshot(f, board('cancelled-last-waiter-still-owns-issued-cleanup'));
        assert.deepEqual(rows(cleaning.executions), []);
        const row = preparation(cleaning, 'LastWaiter');
        assert.equal(object(row.native).generation, last.generation);
        assert.equal(object(row.native).status, 'cancelled');
        assert.equal(row.admittedAt, undefined);
        assert.equal(row.phase, 'cleaning');
        assert(Array.isArray(row.outstanding) && row.outstanding.length > 0);
      }
      releaseOpen.resolve();
      if (!lastWaiter) {
        await arrived(d, 'survivor-read-after-provider-confirmation');
        const active = yield* snapshot(f, board('only-the-surviving-waiter-admitted'));
        const admitted = preparation(active, 'LastWaiter');
        assert.equal(admitted.phase, 'admitted');
        assert(Number.isFinite(admitted.admittedAt));
        assert.equal(object(admitted.native).generation, last.generation);
        const [only] = rows(active.executions);
        assert.equal(rows(active.executions).length, 1);
        assert.equal(only?.name, 'LastWaiter');
        assert.equal(object(only.active).cwd, view.cwd);
        // Hold a real writable handle independently of OMP's task lifetime without modifying its bytes.
        mountedHandle = openSync(join(string(view.cwd), x), 'r+');
        yield* cancelOwned(last.id, 'cancel-admitted-survivor');
        releaseModel.resolve();
        yield* native(wait('native-wait-while-mounted-handle-is-held'));
        // Native wait may return cancellation before the task body has actually exited.
        const deadline = performance.now() + 5_000;
        for (;;) {
          const saved = rows(readSavedBoard(f).preparations).find(row => row.name === 'LastWaiter');
          assert(saved, 'The original admitted job is missing from durable preparation history');
          if (Number.isFinite(object(saved.native).endTime) && Array.isArray(saved.outstanding) && saved.outstanding.includes('writable-handles')) break;
          assert(performance.now() < deadline, 'The cancelled executor did not reach terminal status with its writable handle reported as pending');
          await Bun.sleep(25);
        }
        const draining = yield* snapshot(f, board('native-terminal-is-not-mounted-handle-cleanup'));
        const retired = preparation(draining, 'LastWaiter');
        assert.equal(object(object(draining.jobActivity).counts).cleaning, 1);
        assert.equal(object(retired.native).status, 'cancelled');
        assert(Number.isFinite(object(retired.native).endTime));
        assert.equal(retired.phase, 'cleaning');
        assert(Array.isArray(retired.outstanding) && retired.outstanding.includes('writable-handles'));
        closeSync(mountedHandle);
        mountedHandle = undefined;
      }
      yield* native(wait('native-wait-for-cancellation-results'));
    },
    async *LastWaiter() {
      assert(!lastWaiter, 'A cancelled last waiter reached the installed model');
      yield* inspectNative(x, 'survivor-read-after-provider-confirmation', original);
      await releaseModel.promise;
    },
  }, turn => actorInput(f, turn));
  const restoreLauncher = installNativeFaultPreload(f, join(import.meta.dir, 'autonomous-prepare-fault.ts'));
  const abort = new AbortController();
  const fail = d.fail.bind(d);
  d.fail = error => { fail(error); abort.abort(d.failure); };
  Object.assign(f.env, {
    CONDUCTOR_ACCEPTANCE_PREPARE_PROVIDER: join(f.packageRoot, 'native', 'workspace', 'dist',
      `${process.platform}-${process.arch}`, process.platform === 'win32' ? 'omp-workspace.exe' : 'omp-workspace'),
    CONDUCTOR_ACCEPTANCE_PREPARE_RECEIPT: opens,
    CONDUCTOR_ACCEPTANCE_PREPARE_GATE: new URL('/hold', d.server.url).href,
  });
  d.hold = async pid => {
    const frame = json(readFileSync(opens, 'utf8').trim().split('\n').at(-1)!);
    const workspace = object(readSavedBoard(f).workspace);
    assert.equal(frame.hostPid, pid);
    assert.equal(frame.providerPid, object(workspace.provider).pid);
    assert.equal(frame.epoch, workspace.runEpoch);
    assert(typeof frame.threadId === 'number' && frame.threadId >= 0);
    assert(typeof frame.responseBytes === 'number' && frame.responseBytes > 21);
    f.evidence.note('real-provider-open-awaiting-confirmation', frame);
    opened.resolve(frame);
    await releaseOpen.promise;
    return new Response(null, { status: 204 });
  };
  try {
    await liveRpc(f, f.evidence, goal, { deadline: 45_000, signal: abort.signal });
    if (d.failure) throw d.failure;
  } finally {
    releaseOpen.resolve();
    releaseModel.resolve();
    if (mountedHandle !== undefined) closeSync(mountedHandle);
    d.stop();
    restoreLauncher();
    for (const key of ['CONDUCTOR_ACCEPTANCE_PREPARE_PROVIDER', 'CONDUCTOR_ACCEPTANCE_PREPARE_RECEIPT',
      'CONDUCTOR_ACCEPTANCE_PREPARE_GATE']) delete f.env[key];
  }
  assert.equal(readFileSync(opens, 'utf8').trim().split('\n').length, 1, 'Both native jobs must share one provider open');
  const saved = readSavedBoard(f);
  const workspace = object(saved.workspace);
  assert.equal(workspace.coordinator, undefined);
  assert.equal(workspace.provider, undefined);
  assert.equal(object(workspace.cleanupProgress).stage, 'released');
  assert.equal(existsSync(string((await opened.promise).cwd)), false, 'Provider registration cleared while its mounted view is still readable');
  const receipts = rows(saved.preparations);
  assert.equal(receipts.length, 2);
  for (const row of receipts) {
    const native = object(row.native);
    assert.equal(row.phase, 'settled');
    assert.deepEqual({ id: native.id, generation: native.generation }, accepted.get(string(row.name)));
    assert.equal(native.status, 'cancelled');
    assert(Number.isFinite(native.endTime));
    assert.deepEqual(row.outstanding, []);
    if (lastWaiter) {
      assert.equal(row.admittedAt, undefined);
      assert.equal(row.executionId, undefined);
      assert.equal(row.attemptId, undefined);
    }
  }
  const executions = saved.executions === undefined ? [] : rows(saved.executions);
  assert.deepEqual(executions.map(row => row.name), lastWaiter ? [] : ['LastWaiter']);
  if (executions.length) {
    assert.equal(executions[0]!.active, undefined);
    const history = rows(executions[0]!.history);
    assert.equal(history.length, 1);
    assert.deepEqual(object(history[0]?.nativeJob), accepted.get('LastWaiter'));
  }
  assertFiles(f, 'worktree-after-native-cancel-and-release', f.cwd, { [x]: original, 'src/parallel.tmp': null });
  unchangedGit(f, 'native-cancel-does-not-change-git', before);
}

// OMP normally keeps native task IDs unique within one session. Seed and evict one
// real native job before the restarted coordinator runs so the real task's preferred ID is reused.
function reusableJobPreload(f: InstalledFixture, id: string, ownerId: string) {
  const preload = join(f.dir, 'native-job-reuse.mjs');
  const marker = join(f.evidence.dir, 'native-job-reuse.json');
  // The pinned OMP manager has an ESM-only export; anchor to the installed CLI's package.
  const manager = realpathSync.native(join(dirname(dirname(f.installedCli)), 'src', 'async', 'job-manager.ts'));
  writeFileSync(preload, `
import { strict as assert } from 'node:assert';
import { writeFileSync } from 'node:fs';
import { AsyncJobManager } from ${JSON.stringify(pathToFileURL(manager).href)};
const id = ${JSON.stringify(id)};
const ownerId = ${JSON.stringify(ownerId)};
const prototype = AsyncJobManager.prototype;
assert.equal(typeof prototype.getConductorJob, 'function', 'The installed shared hooks must patch the observed manager');
const register = prototype.register;
let seed;
prototype.register = function (type, label, body, options) {
  if (type === 'task' && options?.agentId === ownerId && options.id === ownerId) {
    assert(!seed, 'Expected one native coordinator on the restarted launcher');
    const seededId = register.call(this, 'extension', 'Fixture ID reuse seed', async () => 'Fixture seed exited', { id, ownerId });
    assert.equal(seededId, id);
    seed = this.getJob(id);
    assert(seed);
    return register.call(this, type, label, async context => {
      await seed.promise;
      assert.equal(seed.status, 'completed');
      assert.equal(this.evictCompletedJobs({ ownerId }), 1);
      assert.equal(this.getJob(id), undefined);
      return body(context);
    }, options);
  }
  if (type !== 'task' || options?.id !== id || options.ownerId !== ownerId) {
    return register.call(this, type, label, body, options);
  }
  assert(seed && !this.getJob(id), 'The fixture must exercise actual allocation of the retired ID');
  const currentId = register.call(this, type, label, body, options);
  assert.equal(currentId, id);
  const current = this.getJob(id);
  assert(current);
  assert.notEqual(current.generation, seed.generation);
  const staleCancelled = this.cancel(id, { ownerId, conductorGeneration: seed.generation });
  const statusAfterStaleCancel = this.getJob(id)?.status;
  writeFileSync(${JSON.stringify(marker)}, JSON.stringify({
    injection: 'seed-and-evict-native-job', id, ownerId, pid: process.pid, seedGeneration: seed.generation,
    seedStatus: seed.status, currentGeneration: current.generation, staleCancelled, statusAfterStaleCancel,
  }) + '\\n');
  assert.equal(staleCancelled, false);
  assert.equal(statusAfterStaleCancel, 'running');
  return currentId;
};
`);
  return { restore: installNativeFaultPreload(f, preload, 'after-shared-hooks'), marker };
}

function* waitForJob(id: string, label: string, completions: ReadonlySet<string>) {
  const terminal = `<task-result id="${id}" agent="task" status="completed"`;
  for (let n = 0; !completions.has(id) && n < 5; n++) {
    if ((yield* native(wait(`${label}-${n}`))).includes(terminal)) return;
  }
  assert(completions.has(id), `${label}: no completed native result for ${id}`);
}

export async function cancelAndRedispatchReusedId(f: InstalledFixture) {
  const before = f.gitState('before-cancel-and-redispatch');
  await cancelNativePreparation(f, true);
  const stopped = stoppedBoard(f, 'cancelled-before-admission-and-stopped');
  const retiredPreparations = rows(stopped.board.preparations);
  const old = object(retiredPreparations.find(row => row.name === 'LastWaiter'));
  const retired = object(old.native);
  const id = string(retired.id);
  const owner = string(retired.ownerId);
  const goalId = string(stopped.workspace.goalId);
  const goal = object(stopped.board.goalPlan);
  const noCommit = 'Do not create a Git commit.';
  assert(string(goal.text).includes(noCommit));
  assert.deepEqual(goal.constraints, [noCommit]);
  assert.deepEqual(stopped.executions, []);
  assert.deepEqual(stopped.receipts.filter(row => row.attemptId !== 'coordinator'), [],
    'Cancelled preparations must not leave expert operation receipts');
  assert.deepEqual(stopped.board.sealedBatches ?? [], []);
  const resume = 'Resume the existing goal and only read and report; keep the no-commit restriction.';
  const commandReady = Promise.withResolvers<UserCommand>();
  const letExpertContinue = Promise.withResolvers<void>();
  const preload = reusableJobPreload(f, id, owner);
  const opKey = 'successor-report';
  const observed: { successor?: { cwd: string; attemptId: string; executionId: string; generation: unknown } } = {};
  const completions = new Set<string>();
  const d: Driver = scripted(f, {
    async *Main() {
      yield* native(lead('restart-disposable-coordinator', owner));
      yield* waitForJob(owner, 'restart-coordinator-terminal', completions);
    },
    async *Coordinator() {
      const initial = yield* snapshot(f, board('restart-before-explicit-redispatch'));
      const ws = object(initial.workspace);
      assert.equal(ws.goalId, goalId);
      assert(typeof ws.runEpoch === 'number' && ws.runEpoch > Number(stopped.workspace.runEpoch));
      assert.deepEqual(initial.goalPlan, goal);
      assert.deepEqual(rows(initial.executions), [], 'Restart automatically admitted an expert');
      assert.deepEqual(rows(initial.handoffs), [], 'Cancelled preparation produced a handoff');
      await (await commandReady.promise)(`/feedback resume ${resume}`);
      const resumed = yield* snapshot(f, board('resume-confirmed-before-explicit-redispatch'));
      assert.equal(resumed.controlMode, 'running');
      assert(rows(resumed.feedback).some(row => row.intent === 'resume' && row.text === resume &&
        row.appliedRevision === row.receivedRevision && Number.isSafeInteger(row.appliedRevision)));
      assert.deepEqual(rows(resumed.executions), []);
      const start = yield* native(nativeBatch('explicit-redispatch-after-exit', [['LastWaiter', 'Read the existing mounted request. Report only.']]));
      assert(start.includes(`(job \`${id}\`)`), start);
      await arrived(d, 'redispatched-expert-native-read');
      const live = yield* snapshot(f, board('redispatched-expert-admission'));
      const [exec] = rows(live.executions);
      assert.equal(rows(live.executions).length, 1);
      assert.equal(exec?.name, 'LastWaiter');
      const attempt = object(exec?.active);
      assert.equal(attempt.goalRevision, goal.revision);
      const nativeJob = object(attempt.nativeJob);
      assert.equal(nativeJob.id, id);
      const injection = json(readFileSync(preload.marker, 'utf8'));
      f.evidence.note('installed-native-id-reuse-probe', { ...injection, oldPreparation: old.id, oldRunEpoch: old.runEpoch,
        priorInstalledGeneration: retired.generation, runEpoch: ws.runEpoch });
      assert.equal(injection.id, id);
      assert.equal(injection.ownerId, owner);
      assert.equal(injection.seedStatus, 'completed');
      assert.equal(injection.staleCancelled, false);
      assert.equal(injection.statusAfterStaleCancel, 'running');
      assert(Number.isSafeInteger(injection.seedGeneration) && Number.isSafeInteger(injection.currentGeneration));
      assert.notEqual(injection.currentGeneration, injection.seedGeneration);
      assert.equal(nativeJob.generation, injection.currentGeneration);
      const successor = { cwd: string(attempt.cwd), executionId: string(exec?.executionId), attemptId: string(attempt.attemptId),
        generation: nativeJob.generation };
      observed.successor = successor;
      rejected(yield marked(write(`proc://${id}/kill`, ''), 'bare-reused-id-cannot-cancel-new-native-job'), /no exact current native job/i);
      const afterBareCancel = yield* snapshot(f, board('reused-generation-still-admitted'));
      assert.deepEqual(object(rows(afterBareCancel.executions)[0]?.active).nativeJob, nativeJob);
      assert.equal(object(rows(afterBareCancel.executions)[0]?.active).attemptId, successor.attemptId);
      letExpertContinue.resolve();
      yield* waitForJob(id, 'redispatched-native-terminal', completions);
      yield* run(project('complete', { revision: goal.revision }, 'complete-redispatched-goal'));
      yield* run(report('not_committed'));
      const final = yield* snapshot(f, board('one-redispatched-handoff'));
      assert.deepEqual(rows(final.handoffs).map(row => row.attemptId), [successor.attemptId]);
      assert.equal(object(final.reportedGit).state, 'not_committed');
    },
    async *LastWaiter() {
      const plan = yield* initPlan('redispatched-expert', 'Read the mounted request and report without editing.');
      yield* inspectNative(x, 'redispatched-expert-native-read', original);
      await letExpertContinue.promise;
      yield* finishPlan('redispatched-expert', plan);
      const submit = handoff(opKey, 'submit');
      const first = reportOnly(yield* run(submit));
      const replay = reportOnly(yield* run(marked(submit, 'repeat-same-redispatched-handoff')));
      assert.equal(replay.batchId, first.batchId);
    },
  }, turn => {
    actorInput(f, turn);
    const job = turn.actor === 'Main' ? owner : turn.actor === 'Coordinator' ? id : undefined;
    if (job && !completions.has(job) && turn.text.includes(`<task-result id="${job}" agent="task" status="completed"`)) {
      completions.add(job);
      f.evidence.note('native-completion-in-provider-input', { actor: turn.actor, id: job });
    }
  });
  const abort = new AbortController();
  const fail = d.fail.bind(d);
  d.fail = error => { fail(error); abort.abort(d.failure); };
  try {
    await liveRpc(f, f.evidence, fixturePrompt(resume), { deadline: 70_000, signal: abort.signal,
      onStart(_steer, command) { commandReady.resolve(command); } });
    if (d.failure) throw d.failure;
  } finally {
    letExpertContinue.resolve();
    d.stop();
    preload.restore();
  }
  const { successor } = observed;
  assert(successor, 'The restarted launcher never admitted the successor');
  const after = stoppedBoard(f, 'reused-id-cleanup-and-one-durable-handoff');
  assert.equal(after.workspace.goalId, goalId);
  assert.equal(after.workspace.coordinator, undefined);
  assert.equal(after.workspace.provider, undefined);
  const cleanup = object(after.workspace.cleanupProgress);
  assert.equal(cleanup.stage, 'released');
  assert.equal(existsSync(successor.cwd), false, 'Redispatched view remained accessible after release');
  const retained = rows(after.board.preparations);
  assert.equal(retained.length, 3);
  assert.deepEqual(retained.filter(row => row.runEpoch === old.runEpoch), retiredPreparations);
  const next = object(retained.find(row => row.attemptId === successor.attemptId));
  assert.notEqual(next.id, old.id);
  assert.equal(next.runEpoch, after.workspace.runEpoch);
  assert.equal(next.executionId, successor.executionId);
  assert.equal(next.phase, 'settled');
  assert.deepEqual(next.outstanding, []);
  const nativeJob = object(next.native);
  assert.equal(nativeJob.id, id);
  assert.equal(nativeJob.generation, successor.generation);
  assert.equal(nativeJob.status, 'completed');
  assert(Number.isFinite(nativeJob.endTime));
  assert.deepEqual(after.executions.map(exec => [exec.id, exec.attempts.map(attempt => attempt.attemptId)]),
    [[successor.executionId, [successor.attemptId]]]);
  const receipt = object(after.receipts.find(row => row.attemptId === successor.attemptId && row.opKey === opKey));
  assert.equal(receipt.kind, 'contribution');
  assert.equal(after.receipts.filter(row => ['contribution', 'handoff'].includes(String(row.kind))).length, 1);
  assert.equal(receipt.state, 'succeeded');
  const batchId = string(object(receipt.result).batchId);
  assert.deepEqual(rows(after.board.sealedBatches).map(batch => [batch.batchId, batch.producerAttemptId, batch.receiptKey, batch.paths]),
    [[batchId, successor.attemptId, opKey, []]]);
  assert.deepEqual(after.board.publications ?? [], [], 'A report-only handoff must not write worktree files');
  f.evidence.note('redispatch-cleanup-and-receipt', { cleanup, retired: old, successor: next, receipt, batchId });
  assertFiles(f, 'redispatch-read-only-kept-worktree', f.cwd, { [x]: original, 'src/parallel.tmp': null });
  assert.deepEqual(f.gitState('forbidden-git-unchanged-after-reused-id-redispatch'), before);
}

export async function drainAndControl(f: InstalledFixture, action: 'pause' | 'stop') {
  const goal = fixturePrompt('During a native write, preserve the existing worktree and do not request a commit.');
  const before = f.gitState('before-native-writer');
  const writerReady = Promise.withResolvers<number>();
  const writerRelease = Promise.withResolvers<void>();
  const commandReady = Promise.withResolvers<UserCommand>();
  const changed = 'request=private-drain\nresponse=old\n';
  const d: Driver = scripted(f, {
    async *Main() { yield* native(lead()); await finished(d, 'Coordinator'); yield* native(wait('wait-entire-native-team')); },
    async *Coordinator() {
      const { revision } = yield* initializeGoal(f, goal);
      yield* native(nativeBatch('start-native-writer', [['Writer', 'Write privately while a native background process is held.']]));
      const pid = await writerReady.promise;
      const live = yield* snapshot(f, board('live-writer-before-control'));
      const current = object(rows(live.executions).find(row => row.name === 'Writer')?.active);
      assertFiles(f, 'writer-has-real-private-bytes', string(current.cwd), { [x]: changed, 'src/parallel.tmp': 'Writer\n' });
      assertFiles(f, 'physical-worktree-before-drain', f.cwd, { [x]: original, 'src/parallel.tmp': null });
      f.evidence.note('native-mounted-writer-active', { pid, attemptId: current.attemptId });
      const completed = yield* run(project('complete', { revision }, 'mark-goal-only-while-writer-held'));
      assert.equal(object(completed.completion).revision, revision);
      unchangedGit(f, 'completion-while-writer-held-does-not-commit', before);
      const command = await commandReady.promise;
      await command(`/feedback ${action} Preserve this active writer for the control test.`);
      const state = yield* snapshot(f, board('control-during-native-write'));
      assert(['paused', 'stopping', 'stopped'].includes(String(state.controlMode)));
      assertFiles(f, 'private-and-real-are-separate-during-control', f.cwd, { [x]: original, 'src/parallel.tmp': null });
      if (action === 'pause') {
        rejected(yield marked(shell('git status --short'), 'native-shell-denied-while-paused'), /paused|stopped|recovering/i);
        await command('/feedback resume Let the existing writer settle without starting a replacement.');
        const resumed = yield* snapshot(f, board('resume-original-writer'));
        assert.equal(resumed.controlMode, 'running');
        assert.equal(object(rows(resumed.executions)[0]?.active).attemptId, current.attemptId);
      }
      writerRelease.resolve();
      if (action === 'pause') await finished(d, 'Writer');
      yield* native(wait('native-writer-drained'));
    },
    async *Writer() {
      yield* inspectNative(x, 'writer-observes-input-before-drain', original);
      yield* native(marked(edit(x, 'request=old', 'request=private-drain'), 'private-before-background-job'));
      // The background command is audited against the current mounted revision, not the pre-edit read.
      yield* inspectNative(x, 'writer-rereads-private-bytes-before-command', changed);
      // probe.cjs writes and holds a real file in the mounted view until its HTTP request is released.
      yield* native(marked(shell(`node probe.cjs hold ${new URL('/hold', d.server.url)} Writer &`), 'start-background-writer'));
      if (action === 'pause') {
        await arrived(d, 'resume-original-writer');
        yield* native(wait('wait-for-own-native-writer'));
        yield* run(handoff('drained-writer-blocked-report', 'blocked'));
      } else {
        await writerRelease.promise;
      }
    },
  }, turn => actorInput(f, turn));
  d.hold = async pid => {
    writerReady.resolve(pid);
    await writerRelease.promise;
    return new Response(null, { status: 200 });
  };
  try {
    await liveRpc(f, f.evidence, goal, { deadline: 70_000, onStart(_steer, command) { commandReady.resolve(command); } });
    if (d.failure) throw d.failure;
  } finally {
    writerRelease.resolve();
    d.stop();
  }
  const state = readSavedBoard(f);
  assert.equal(rows(state.executions).length, 1, 'A stop or resume produced an automatic replacement');
  assert.notEqual(object(state.control).mode, 'stopping', 'Stop did not drain its native job');
  assertFiles(f, 'worktree-after-drained-control', f.cwd, { [x]: original, 'src/parallel.tmp': null });
  assert.deepEqual(f.gitState('no-git-side-effect-after-control-and-exit'), before);
}

export async function narrowPanel(f: InstalledFixture) {
  const goal = fixturePrompt('Inspect the goal state even though independent delivery evidence is unavailable.');
  const direction = 'Review the request fixture without running tests or committing.';
  const condition = { id: 'request', text: 'Read the request fixture.', memberNames: ['PanelReader'] };
  const before = f.gitState('before-narrow-panel');
  const operatorSent = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const d: Driver = scripted(f, {
    async *Main() {
      yield* native(lead());
      yield sessionEnd;
      yield* snapshot(f, board('main-editor-after-panel'));
    },
    async *Coordinator() {
      const { revision } = yield* initializeGoal(f, goal);
      await operatorSent.promise;
      const state = yield* snapshot(f, board('terminal-user-direction'));
      const feedback = rows(state.feedback).find(row => row.intent === 'direction' && row.text === direction);
      assert(feedback, 'The PTY user direction was not recorded.');
      const updated = yield* snapshot(f, project('update', { revision, text: direction, source: `feedback:${feedback.feedbackId}`,
        conditions: [condition] }, 'terminal-goal-update'));
      const updatedRevision = object(updated.goalPlan).revision;
      assert.equal(updated.historicalOriginal, goal);
      yield* native(call('task', { context: 'Read from the assigned mounted view; leave files unchanged.',
        tasks: [{ name: 'PanelReader', task: 'P0Actor_PanelReader: Read the request fixture and report what actually ran.',
          solutionSpace: 'Read only; do not run tests.' }] }, 'terminal-launch-temporary-expert'));
      await finished(d, 'PanelReader');
      yield* native(wait('terminal-expert-native-result'));
      yield* run(project('complete', { revision: updatedRevision }, 'terminal-goal-completion'));
      yield* run(report('blocked'));
      yield* snapshot(f, board('terminal-goal-completed-delivery-blocked'));
      await release.promise;
    },
    async *PanelReader() {
      const plan = yield* initPlan('terminal-expert', 'Read the request fixture');
      yield* inspectNative(x, 'terminal-expert-read', original);
      yield* finishPlan('terminal-expert', plan);
      const receipt = yield* snapshot(f, handoff('terminal-expert-report', 'submit', {
        summary: 'Read the request fixture.', evidence: [`Read ${x}. Tests were not run.`],
      }));
      assert.equal(receipt.disposition, 'no_change');
      assert.notEqual(receipt.worktreeApplied, true);
      assert.deepEqual(receipt.paths, []);
    },
  }, turn => {
    actorInput(f, turn);
    if (turn.actor !== 'PanelReader' || turn.index !== 0) return;
    const system = turn.wire.instructions.join('\n');
    assert(system.includes(`Current team goal (revision 2):\n${direction}`));
    assert(system.includes('Condition request (revision 2; members: PanelReader): Read the request fixture.'));
    const sourceLine = system.match(/^Expert role source: (\{.*\})\.$/m);
    assert(sourceLine, 'The temporary expert did not receive its resolved role source.');
    const roleSource = json(sourceLine[1]!);
    assert.equal(roleSource.kind, 'task');
    assert.equal(roleSource.name, 'task');
    assert.equal(roleSource.source, 'bundled');
    assert.match(string(roleSource.digest), /^[0-9a-f]{64}$/);
    assert.match(system, /Native team IRC is (available|unavailable)/);
    assert(!system.includes(goal), 'Superseded startup direction was presented to the new expert.');
  });
  try {
    await terminal(d, goal, false, async (send, painted) => {
      await painted('Main leaves the coordinator running', 'P0 finished Main');
      await arrived(d, 'goal-created');
      send(`/feedback ${direction}\r`);
      await painted('user direction recorded', 'Feedback #1 recorded', true);
      operatorSent.resolve();
      const result = json((await arrived(d, 'terminal-goal-completed-delivery-blocked')).text);
      assert.equal(object(result.completion).revision, 2);
      assert.equal(object(result.reportedGit).state, 'blocked');
      assert.equal(result.goal, direction);
      assert.equal(result.historicalOriginal, goal);
      const attempt = rows(rows(result.executions).find(row => row.name === 'PanelReader')?.history).at(-1)!;
      assert.equal(object(attempt.roleSource).kind, 'task');
      assert.equal(attempt.goalRevision, 2);
      assert.deepEqual(attempt.conditionRevisions, { request: 2 });
      send('/hub\r');
      await painted('native history hub', 'Activity', true);
      send('\r');
      await painted('coordinator transcript goal completion', '登记目标完成', true);
      await painted('coordinator transcript delivery report', '交付受阻');
      send('\x13');
      send('/team\r');
      await painted('team opens on the member list', '筛选成员', true);
      send('5/当前目标\r\r');
      await painted('current condition on the goal card', 'Condition request r2 · PanelReader: Read the request fixture.', true);
      await painted('sourced goal update', 'Goal source: feedback #1', true);
      await painted('superseded goal is explicitly historical', 'Historical startup goal:', true);
      send('2');
      await painted('task view distinguishes native executions', '实际执行', true);
      send('/Expert source:\r\r');
      await painted('temporary role from the actual attempt', 'Expert source: Temporary task · bundled', true);
      await painted('goal revision pinned to the attempt', 'Attempt goal: r2', true);
      await painted('member condition pinned to the attempt', 'Condition revisions: request r2', true);
      send('1');
      await painted('actual Members list', '筛选成员', true);
      send('/PanelReader\r');
      await painted('filter to the real expert', '筛选：PanelReader / 1 条', true);
      send('\r');
      await painted('the recorded plan is historical after handoff', '历史计划', true);
      await painted('the plan step is readable', 'Read the request fixture', true);
      send('\x1b[F');
      await painted('unrun tests are not check evidence', 'Tests were not run.', true);
      send('4');
      await painted('team delivery', '筛选交付', true);
      send('/Git 交付\r\r');
      await painted('delivery reported blocked independently', 'Coordinator reports: blocked', true);
      // Leave detail, clear the filter, then close the overlay.
      send('\x1b[27u\x1b[27u\x1b[27u');
      release.resolve();
      await finished(d, 'Coordinator');
      await finished(d, 'Main');
      d.reopen('Main');
      send(`${goal} Read the board again in the restored editor.\r`);
      const restored = json((await arrived(d, 'main-editor-after-panel')).text);
      assert.equal(object(restored.completion).revision, object(result.completion).revision);
      assert.equal(object(restored.reportedGit).state, 'blocked');
      await painted('main editor completes the next read-only turn', 'P0 finished Main', true);
    }, { cols: 78, rows: 26 });
  } finally {
    operatorSent.resolve();
    release.resolve();
    d.stop();
  }
  assert.deepEqual(f.gitState('panel-did-not-touch-git'), before);
}
