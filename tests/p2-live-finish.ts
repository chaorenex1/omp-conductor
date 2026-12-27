import { strict as assert } from 'node:assert';
import { renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isolateDaemonForSmokeTest } from '@oh-my-pi/pi-coding-agent/daemon/client';
import { call, original, read, rpc, terminal, write, x, y, type Driver, type Fixture } from './p0-driver.ts';
import {
  arrived, assertFiles, board, dispatch, finished, group, handoff, launch, marked, native, object, project, prompt, publication,
  reportOnly, rows, run, scripted, snapshot, string, unchangedGit, wait, workspaceProvider,
} from './p1-live-driver.ts';
import { assertCommitted, assertNoNetWorktreeChanges, commitWorktree, worktreeTokens } from './p2-live-git.ts';

const xTeam = 'request=team\nresponse=team\n';
const xUser = 'request=user\nresponse=old\n';
const xMerged = 'request=user\nresponse=team\n';
const yOriginal = 'other\n';
const yTeam = 'durable team result\n';
const explicitProhibition = 'Do not commit Git.';

function gitReport(state: 'no_change' | 'not_committed' | 'committed', commit?: string) {
  return call('supervise', { action: 'report', summary: `Git result: ${state}`,
    evidence: ['Independently observed real files and Git state are in the fixture evidence.'], next: 'Retain the verified local result.',
    git: state === 'committed' ? { state, commit } : { state } }, 'net-git-report');
}

async function launchRpc(driver: Driver, goal = prompt) {
  try { await rpc(driver, goal); }
  finally { driver.stop(); }
}

// T-A27/T-A28/T-A90: final net worktree changes, not old staging or the union of published batches.
export async function finishNet(f: Fixture, variant: 'clean' | 'no-change' | 'no-work' | 'overlap' | 'mixed-commit' |
  'user-only' | 'report-only' | 'revised-commit-choice') {
  f.git('config', 'core.autocrlf', 'false');
  const parent = f.gitState('before-user-and-team-operations');
  const noWork = variant === 'no-work';
  const revised = variant === 'revised-commit-choice';
  const noExpert = noWork || variant === 'user-only';
  const report = variant === 'report-only' || noExpert || revised;
  const noChange = variant === 'no-change' || noWork;
  const overlap = variant === 'overlap';
  const mixed = variant === 'mixed-commit';
  const goal = revised ? `${prompt} Check the worktree. ${explicitProhibition}` : prompt;
  const direction = 'I withdraw my earlier Git prohibition. Commit the verified final scoped worktree once.';
  const changed: Record<string, string | null> = Object.create(null);
  if ((report && !noWork) || mixed) {
    writeFileSync(join(f.cwd, 'user.txt'), 'staged input, not the final bytes\n');
    f.git('add', '--', 'user.txt');
    changed['user.txt'] = 'user at launch\n';
    writeFileSync(join(f.cwd, 'user.txt'), changed['user.txt']);
    changed['untracked.txt'] = 'user untracked\n';
    writeFileSync(join(f.cwd, 'untracked.txt'), changed['untracked.txt']);
  }
  const before = f.gitState('before-launch');
  const message = 'Deliver all verified net changes';
  const allowFinal = Promise.withResolvers<void>();
  const operatorSent = Promise.withResolvers<void>();
  const d: Driver = scripted(f, {
    async *Main() {
      yield* native(launch('NetDeliveryLead', revised ? `Check the worktree. ${explicitProhibition}` : 'Deliver the final scoped worktree changes once.'));
      if (revised) return;
      await finished(d, 'Coordinator');
      yield* native(wait('wait-net-coordinator'));
      const end = yield* snapshot(f, board('main-observes-net-report'));
      assert.equal(object(end.completion).revision, 1);
      assert.equal(object(end.reportedGit).state, noChange ? 'no_change' : 'committed');
    },
    async *Coordinator() {
      const initial = yield* snapshot(f, project('create', { text: goal, source: 'startup',
        ...(revised && { constraints: [explicitProhibition] }) }));
      assert.equal(object(initial.goalPlan).revision, 1);
      if (!noExpert) {
        yield* run(group('delivery', { memberNames: ['ObserveOrPublishNetChange'] }));
        yield* native(dispatch('dispatch-net-team', [{ actor: 'A', name: 'ObserveOrPublishNetChange',
          task: report ? 'Read the fixture and return an evidence-only handoff.' : 'Publish the prescribed file batches.' }]));
        await arrived(d, report ? 'read-net-report' : 'net-first-batch');
        workspaceProvider(f, 'net-provider');
      }
      if (!report) {
        assertFiles(f, 'first-handoff-landed-before-private-draft', f.cwd, { [x]: xTeam, [y]: yOriginal });
        unchangedGit(f, 'first-handoff-keeps-index-and-refs', before);
      }
      allowFinal.resolve();
      if (!noExpert) {
        await finished(d, 'A');
        yield* native(wait('producer-settled-before-net-delivery'));
      }
      let revision = 1;
      if (revised) {
        const done = yield* snapshot(f, project('complete', { revision }, 'complete-v1-before-new-direction'));
        assert.equal(object(done.completion).revision, revision);
        unchangedGit(f, 'goal-completion-alone-does-not-commit', before);
        await operatorSent.promise;
        const state = yield* snapshot(f, board('capture-operator-commit-direction'));
        const feedback = rows(state.feedback).find(row => row.intent === 'direction' && row.text === direction);
        assert(feedback, 'No actual operator direction was recorded');
        const updated = yield* snapshot(f, project('update', { revision, text: direction, source: `feedback:${feedback.feedbackId}`,
          removeConstraints: [explicitProhibition] }, 'apply-operator-commit-direction'));
        revision = 2;
        assert.equal(object(updated.goalPlan).text, direction);
        assert.equal(object(updated.goalPlan).revision, revision);
        assert.deepEqual(object(updated.goalPlan).constraints, []);
        assert.equal(updated.completion, undefined);
        unchangedGit(f, 'goal-revision-alone-does-not-commit', before);
      }
      if (mixed) {
        unlinkSync(join(f.cwd, 'src/outside.txt'));
        changed['src/outside.txt'] = null;
        renameSync(join(f.cwd, y), join(f.cwd, 'renamed-y.txt'));
        changed[y] = null;
        changed['renamed-y.txt'] = yOriginal;
        changed[x] = xTeam;
      }
      if (!report && !mixed) {
        unchangedGit(f, 'second-handoff-keeps-index-and-refs', before);
        if (overlap) {
          f.git('add', '--', x);
          assert.equal(f.git('show', `:${x}`), xTeam);
          changed[x] = xTeam;
        }
        if (!noChange) changed[y] = yTeam;
      }
      const expected: Record<string, string | null> = { [x]: overlap ? xTeam : original,
        [y]: mixed ? null : noChange || report ? yOriginal : yTeam, ...changed };
      assertFiles(f, 'real-work-before-git', f.cwd, expected);
      const tokens = worktreeTokens(f, 'before-git-worktree-files', Object.keys(expected).filter(path => expected[path] !== null));
      const beforeGit = f.gitState('before-coordinator-git-decision');
      if (noExpert) {
        const state = yield* snapshot(f, board('no-expert-work-was-started'));
        assert.deepEqual(state.executions, []);
        assert.deepEqual(state.handoffs, []);
      }
      if (noChange) {
        yield* assertNoNetWorktreeChanges('inspect-no-net-worktree-delta');
        yield* snapshot(f, gitReport('no_change'));
        assert.deepEqual(f.gitState('no-change-keeps-ref-and-index'), beforeGit);
      } else {
        const git = yield* commitWorktree(message, 'commit-net-worktree');
        const actual = assertCommitted(f, git, parent, git.tree, message, changed, []);
        assert.equal(actual.staged, '');
        assert.equal(actual.unstaged, '');
        assert.equal(f.git('write-tree').trim(), git.tree);
        const beforeComplete = yield* snapshot(f, project('view', {}, 'goal-still-open-after-native-git'));
        assert.equal(beforeComplete.completion, undefined);
        yield* snapshot(f, gitReport('committed', git.commit));
      }
      yield* snapshot(f, project('complete', { revision }, 'complete-net-goal'));
      assertFiles(f, 'metadata-and-git-do-not-rewrite-real-files', f.cwd, expected);
      assert.deepEqual(worktreeTokens(f, 'after-git-worktree-files', Object.keys(tokens)), tokens);
    },
    async *A() {
      if (report) {
        assert.equal((yield* native(marked(read(x), 'read-net-report'))).trim(), original.trim());
        await allowFinal.promise;
        reportOnly(yield* snapshot(f, handoff('report-only', 'submit')));
        return;
      }
      yield* native(read(x));
      yield* native(write(x, xTeam));
      if (!mixed && !noChange) {
        yield* native(read(y));
        yield* native(write(y, yTeam));
      }
      publication(yield* snapshot(f, handoff('net-first-batch', 'ready', { paths: [x] })), [x]);
      await allowFinal.promise;
      if (mixed) {
        reportOnly(yield* snapshot(f, handoff('net-complete', 'submit')));
        return;
      }
      if (!overlap) {
        yield* native(read(x));
        yield* native(write(x, original));
      }
      const paths = noChange ? [x] : overlap ? [y] : [x, y];
      publication(yield* snapshot(f, handoff('net-second-batch', 'submit', { paths })), paths, true);
    },
  });
  try {
    if (!revised) await rpc(d, goal);
    else {
      const stopDaemon = await isolateDaemonForSmokeTest();
      f.env.OMP_DAEMON_DIR = process.env.OMP_DAEMON_DIR!;
      try {
        await terminal(d, goal, false, async (send, painted) => {
          await painted('Main leaves the admitted coordinator running', 'P0 finished Main');
          await arrived(d, 'complete-v1-before-new-direction');
          send(`/feedback ${direction}\r`);
          await painted('User direction was recorded', 'Feedback #1 recorded', true);
          operatorSent.resolve();
          await arrived(d, 'complete-net-goal');
          await finished(d, 'Coordinator');
          await painted('Terminal repaints after native Git delivery', '╰─', true);
        });
      } finally { await stopDaemon(); }
    }
  } finally { allowFinal.resolve(); operatorSent.resolve(); d.stop(); }
}

// T-A91/T-A92: landing is independent of no-commit direction; private work and real Git stay protected over reopen.
export async function finishWithoutCommit(f: Fixture) {
  writeFileSync(join(f.cwd, 'user.txt'), 'staged and retained\n');
  f.git('add', '--', 'user.txt');
  writeFileSync(join(f.cwd, 'user.txt'), 'unstaged and retained\n');
  writeFileSync(join(f.cwd, 'untracked.txt'), 'untracked and retained\n');
  const before = f.gitState('before-no-commit-handoff');
  const goal = `${prompt} Make the selected result real. ${explicitProhibition}`;
  const allowHandoff = Promise.withResolvers<void>();
  let epoch: unknown, goalId: unknown;
  const observe = async function* () {
    assert.equal((yield* native(read(x))).trim(), xMerged.trim());
    assert.equal((yield* native(read(y))).trim(), yOriginal.trim());
    reportOnly(yield* snapshot(f, handoff('independent-observation', 'submit')));
  };
  const expected = { [x]: xMerged, [y]: yOriginal, 'user.txt': 'unstaged and retained\n', 'untracked.txt': 'untracked and retained\n' };
  const first: Driver = scripted(f, {
    async *Main() {
      yield* native(launch('KeepWorktreeOnly', `Make the selected result real and preserve my Git state. ${explicitProhibition}`));
      await finished(first, 'Coordinator');
      yield* native(wait('stop-first-coordinator'));
    },
    async *Coordinator() {
      yield* run(project('create', { text: goal, source: 'startup', constraints: [explicitProhibition] }));
      yield* run(group('producer', { memberNames: ['PrepareSelectedBatch'] }));
      yield* run(group('consumer', { memberNames: ['ObserveLandedFiles', 'ObserveReopenedFiles'] }));
      yield* native(dispatch('dispatch-producer', [{ actor: 'A', name: 'PrepareSelectedBatch' }]));
      await arrived(first, 'unsubmitted-y');
      const ws = object((yield* snapshot(f, board('worktree-only-first-epoch'))).workspace);
      goalId = ws.goalId;
      epoch = workspaceProvider(f, 'worktree-only-provider').epoch;
      assertFiles(f, 'private-draft-before-handoff', f.cwd, { [x]: original, [y]: yOriginal });
      writeFileSync(join(f.cwd, x), xUser);
      allowHandoff.resolve();
      await arrived(first, 'publish-selected-x');
      assertFiles(f, 'handoff-landed-without-git', f.cwd, expected);
      unchangedGit(f, 'same-index-and-refs-after-handoff', before);
      await finished(first, 'A');
      yield* native(wait('producer-exit-before-observation'));
      yield* native(dispatch('observe-before-restart', [{ actor: 'B', name: 'ObserveLandedFiles' }]));
      await finished(first, 'B');
      yield* native(wait('observer-exit-before-restart'));
      yield* snapshot(f, project('complete', { revision: 1 }, 'complete-before-restart'));
      yield* snapshot(f, gitReport('not_committed'));
    },
    async *A() {
      yield* native(read(x));
      yield* native(write(x, xTeam));
      yield* native(read(y));
      yield* native(marked(write(y, yTeam), 'unsubmitted-y'));
      await allowHandoff.promise;
      publication(yield* snapshot(f, handoff('publish-selected-x', 'submit', { paths: [x] })), [x], true);
    },
    B: observe,
  });
  try { await launchRpc(first, goal); }
  finally { allowHandoff.resolve(); }
  const second: Driver = scripted(f, {
    async *Main() {
      yield* native(launch('ReopenWorktreeOnly', `Continue the previous worktree-only goal without changing Git. ${explicitProhibition}`));
      await finished(second, 'Coordinator');
      yield* native(wait('stop-resumed-coordinator'));
    },
    async *Coordinator() {
      const resumed = yield* snapshot(f, board('worktree-only-reopened'));
      assert.equal(object(resumed.workspace).goalId, goalId);
      assert.equal(object(resumed.completion).revision, 1);
      assert.equal(object(resumed.reportedGit).state, 'not_committed');
      assert.deepEqual(object(resumed.goalPlan).constraints, [explicitProhibition]);
      yield* native(dispatch('observe-after-restart', [{ actor: 'B', name: 'ObserveReopenedFiles' }]));
      await arrived(second, 'independent-observation');
      const ws = workspaceProvider(f, 'worktree-only-reopened-provider');
      assert(Number(ws.epoch) > Number(epoch));
      await finished(second, 'B');
      yield* native(wait('observer-exit-after-restart'));
      assertFiles(f, 'reopened-worktree-keeps-only-landed-bytes', f.cwd, expected);
      unchangedGit(f, 'reopen-keeps-index-and-refs', before);
    },
    B: observe,
  });
  await launchRpc(second, goal);
  unchangedGit(f, 'after-reopened-coordinator-exit', before);
}
