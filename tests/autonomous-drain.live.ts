import { strict as assert } from 'node:assert';
import { liveRpc, type UserCommand } from './autonomous-team-rpc.ts';
import { readSavedBoard, type InstalledFixture } from './autonomous-team-evidence.ts';
import { actorInput, finishPlan, fixturePrompt, initializeGoal, initPlan, inspectNative, lead, nativeBatch, report } from './autonomous-team-scripted.ts';
import { call, edit, json, original, shell, terminal, x, type Driver } from './p0-driver.ts';
import { arrived, assertFiles, board, finished, handoff, marked, native, object, project, rejected, rows, run, scripted, sessionEnd, snapshot, string, unchangedGit, wait } from './p1-live-driver.ts';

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
      await painted('team overview', '团队面板  /  Overview', true);
      send('\r');
      await painted('current condition on the goal card', 'Condition request r2 · PanelReader: Read the request fixture.', true);
      await painted('sourced goal update', 'Goal source: feedback #1', true);
      await painted('superseded goal is explicitly historical', 'Historical startup goal:', true);
      send('5');
      await painted('actual execution list', '团队面板  /  Executions', true);
      send('\r');
      await painted('temporary role from the actual attempt', 'Expert source: Temporary task · bundled', true);
      await painted('goal revision pinned to the attempt', 'Attempt goal: r2', true);
      await painted('member condition pinned to the attempt', 'Condition revisions: request r2', true);
      send('3');
      await painted('actual Members list', '团队面板  /  Members', true);
      send('/PanelReader\r');
      await painted('filter to the real expert', '筛选：PanelReader / 1 条', true);
      send('\r');
      await painted('plan evidence is visible', 'completed: Read the request fixture', true);
      await painted('unrun tests are not check evidence', 'Tests were not run.', true);
      send('8');
      await painted('team delivery', '团队面板  /  Delivery', true);
      send('\r');
      await painted('delivery reported blocked independently', 'Coordinator reports: blocked', true);
      // Use an unambiguous Escape report before the next editor input.
      send('\x1b[27u');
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
