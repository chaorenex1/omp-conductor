import { strict as assert } from 'node:assert';
import { setTimeout as delay } from 'node:timers/promises';
import { call, original, read, rpc, write, x, y, type Driver, type Fixture } from './p0-driver.ts';
import {
  assertFiles, board, branches, dispatch, finished, group, handoff, marked, native, object, project, prompt, publication,
  rows, run, scripted, snapshot, string, ticket, unchangedGit, wait, workspaceProvider,
} from './p1-live-driver.ts';
import { assertCommitted, worktreeTokens } from './p2-live-git.ts';

// T-A117: publish a change to x, then revert it in a later batch. The second
// batch can carry a net change to y. T-A126: stage the team x change instead.
export async function finishNet(f: Fixture, variant: 'clean' | 'no-change' | 'overlap') {
  f.git('config', 'core.autocrlf', 'false');
  const before = f.gitState('before-team-publication');
  const starting = string(before.head);
  const originalTree = f.git('rev-parse', 'HEAD^{tree}').trim();
  const xTeam = 'request=team\nresponse=old\n';
  const yOriginal = 'other\n';
  const yTeam = 'durable team result\n';
  const message = 'Deliver only the net team change';
  const overlap = variant === 'overlap';
  const noChange = variant === 'no-change';
  const settled = { [x]: overlap ? xTeam : original, [y]: noChange ? yOriginal : yTeam };
  f.env.OMP_CONDUCTOR_P0_CHECKS = JSON.stringify({ net: [f.node, '-e', `
    const read = path => require('node:fs').readFileSync(path, 'utf8');
    const actual = [read(${JSON.stringify(x)}), read(${JSON.stringify(y)})];
    const allowed = ${JSON.stringify([[xTeam, yOriginal], [settled[x], settled[y]]])};
    if (!allowed.some(pair => pair.every((value, index) => value === actual[index]))) process.exit(7);
  `] });
  const finish = (label: string) => project('finish', { message }, label);
  const d: Driver = scripted(f, {
    async *Main() {
      yield* native(call('task', { name: 'NetDeliveryLead', goal: 'Publish two real batches and deliver only the net team effect.' }, 'launch'));
      await finished(d, 'Coordinator');
      const report = yield* snapshot(f, board('main-observes-net-delivery'));
      assert.equal(report.closed, true);
      assert.equal(object(report.freeze).state, 'verified');
    },
    async *Coordinator() {
      yield* run(project('prepare'));
      yield* run(project('revise', { revision: 0, goal: { text: 'Deliver the net team change', conditions: [
        { id: 'Net', text: 'Only the intended net contribution remains' },
      ] } }));
      yield* run(group('delivery', { covers: ['Net'] }));
      yield* run(ticket('A', 'PublishNetChange', 'delivery', [x, y], { covers: ['Net'], criteria: ['net'], submissionCheck: 'net' }));
      yield* native(dispatch(d, 'dispatch-net-team', 'A'));
      workspaceProvider(yield* snapshot(f, project('status', {}, 'net-provider')));
      await finished(d, 'A');
      yield* native(wait('producer-settled-before-net-delivery'));
      let submitted = false;
      for (let i = 0; i < 12; i++) {
        const current = yield* snapshot(f, board(`net-plan-${i}`));
        const head = object(current.workspace).head;
        const working = rows(object(current.groupProgress).groups).some(row => rows(row.blockers).some(blocker =>
          blocker.wakeOn === 'group checkpoint settled'));
        if (branches(current, 'delivery').syncedRev === head && !working) {
          const done = yield* snapshot(f, call('group', { action: 'submit', groupId: 'delivery',
            planRev: branches(current, 'delivery').planRev }, 'net-group-complete'));
          assert.equal(done.state, 'done', JSON.stringify(done));
          submitted = true;
          break;
        }
        await delay(75);
      }
      assert(submitted, 'Team checkpoints did not settle');
      const work = unchangedGit(f, 'real-git-unchanged-by-both-team-batches', before);
      assertFiles(f, 'real-work-at-net-freeze', f.cwd, settled);
      const tokens = worktreeTokens(f, 'original-before-net-finish', [x, y]);
      let expectedParent = work;
      if (overlap) {
        f.git('add', '--', x);
        const staged = f.gitState('user-has-staged-the-team-x-hunk');
        assert.equal(f.git('show', `:${x}`), xTeam);
        const blocked = yield* snapshot(f, finish('staged-team-hunk-must-not-be-consumed'));
        assert.equal(blocked.state, 'blocked', JSON.stringify(blocked));
        assert.equal(blocked.delivered, false);
        const failure = object(blocked.failure);
        assert.equal(failure.code, 'USER_LAYER_OVERLAP');
        assert.equal(failure.path, x);
        assert.match(string(failure.approval), /^[a-f0-9]{64}$/);
        assert(rows(failure.ranges).length > 0);
        assert.deepEqual(f.gitState('no-git-update-from-blocked-finish'), staged);
        // Model the user committing the overlapping hunk themselves. Finish must
        // re-read HEAD and never publish their already-committed contribution again.
        f.git('commit', '-qm', 'Operator commits already staged request change');
        expectedParent = f.gitState('operator-commit-is-the-new-real-parent');
        assert.equal(f.git('rev-parse', 'HEAD^').trim(), starting);
        assert.equal(f.git('show', `HEAD:${x}`), xTeam);
      }
      const delivery = yield* snapshot(f, finish('final-net-delivery'));
      const verified = object(delivery.freeze);
      const tree = string(object(verified.binding).tree);
      if (noChange) {
        assert.equal(delivery.state, 'no_change');
        assert.equal(delivery.closed, true);
        assert.equal(delivery.parent, starting);
        assert.equal(delivery.commit, starting);
        assert.equal(delivery.targetRef, expectedParent.ref);
        assert.equal(delivery.tree, originalTree);
        assert.equal(tree, originalTree);
        assert.equal(verified.disposition, 'no_change');
        assert.deepEqual(f.gitState('no-change-did-not-create-an-empty-commit-or-change-index'), expectedParent);
      } else {
        const actual = assertCommitted(f, delivery, expectedParent, tree, message, { [y]: yTeam });
        assert.equal(actual.staged, '');
        assert.equal(actual.unstaged, '');
      }
      assertFiles(f, 'after-net-delivery-worktree-content', f.cwd, settled);
      assert.deepEqual(worktreeTokens(f, 'original-after-net-finish', [x, y]), tokens,
        'Finishing rewrote or replaced a real worktree file');
    },
    async *A() {
      yield* native(marked(read(x), 'read-x-before-first-batch'));
      yield* native(marked(write(x, xTeam), 'prepare-first-x-value'));
      publication(yield* snapshot(f, handoff('net-first-batch', 'ready', { paths: [x] })), [x]);
      assertFiles(f, 'first-batch-is-visible-on-real-disk', f.cwd, { [x]: xTeam, [y]: yOriginal });
      unchangedGit(f, 'first-batch-not-a-git-commit', before);
      if (!overlap) {
        yield* native(marked(read(x), 'read-real-x-before-reverting'));
        yield* native(marked(write(x, original), 'revert-first-published-change'));
      }
      if (!noChange) {
        yield* native(marked(read(y), 'read-y-before-net-change'));
        yield* native(marked(write(y, yTeam), 'prepare-durable-y-value'));
      }
      const paths = noChange ? [x] : overlap ? [y] : [x, y];
      publication(yield* snapshot(f, handoff('net-second-batch', 'submit', { paths })), paths, true);
    },
  });
  try { await rpc(d, prompt); }
  finally { d.stop(); }
}
