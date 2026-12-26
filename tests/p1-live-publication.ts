import { strict as assert } from 'node:assert';
import { call, edit, original, outside, read, rpc, x, y, type Driver, type Fixture } from './p0-driver.ts';
import {
  arrived, assertFiles, board, branches, dispatch, duty, finished, group, handoff, ids, marked, native, object, project,
  prompt, publication, receipt, rejected, result, rows, run, scripted, snapshot, string, ticket, unchangedGit, wait, winfsp,
} from './p1-live-driver.ts';

// T-A111 / T-A123 (historical replay) / T-A124 (original epoch).
export async function automaticPublication(f: Fixture) {
  const initial = f.gitState('original-before');
  const outside0 = 'outside-unchanged\n', outside1 = 'outside=first\n', outside2 = 'outside=second\n';
  const value = (label: string) => `request=${label}\nresponse=old\n`;
  const user = { 'user.txt': 'user-unstaged\n', 'untracked.txt': 'user-untracked\n' };
  const observed = (label: string, a: string, b: string, c: string) =>
    assertFiles(f, label, f.cwd, { [x]: a, [y]: b, [outside]: c, ...user });
  const sealA = handoff('A-seal', 'submit', { paths: [x] });
  let attemptA: string;
  let branchRoot: string;
  const d: Driver = scripted(f, {
    async *Main() {
      yield* native(call('task', { name: 'PublicationLead', goal: 'Publish verified batches while preserving isolated drafts and both user Git layers.' }, 'launch'));
      await finished(d, 'Coordinator');
      yield* snapshot(f, board('main-final'));
    },
    async *Coordinator() {
      yield* run(project('analyze'));
      yield* run(project('prepare'));
      yield* run(group('production'));
      yield* run(ticket('A', 'PublishOwnedRequest', 'production', [x, outside]));
      yield* run(ticket('B', 'PublishRemainingResponse', 'production', [x, y]));
      yield* native(dispatch(d, 'dispatch-pair', 'A', 'B'));
      await arrived(d, 'B-draft');
      await arrived(d, 'A-draft-outside');
      const status = winfsp(yield* snapshot(f, project('status', {}, 'winfsp-status')));
      branchRoot = string(object(object(status.views).production).cwd);
      assert.notEqual(branchRoot, f.cwd);
      const plan = yield* snapshot(f, board('before-first-batch', { groupId: 'production' }));
      attemptA = string(object(duty(plan, ids(d, 'A')[0]!).active).attemptId);
      assert.equal(branches(plan, 'production').cwd, branchRoot);
      yield* native(wait('coordinator-waits-for-native-jobs'));
      await finished(d, 'A');
      await finished(d, 'B');
      const historic = yield* snapshot(f, receipt(attemptA, 'A-seal', 'coordinator-historical'));
      assert.equal(object(object(historic.receipt).result).publishedRev, result(d, 'A-seal').publishedRev);
      const final = yield* snapshot(f, board('coordinator-final', { groupId: 'production' }));
      assert.equal(object(final.workspace).head, result(d, 'B-final').publishedRev);
      const notices = yield* snapshot(f, board('publication-notices', { view: 'changes', groupId: 'production', cursor: 0, limit: 50 }));
      const batchIds = rows(notices.items).filter(item => item.kind === 'published').map(item => item.batchId);
      for (const label of ['A-first', 'A-second', 'A-seal', 'B-final']) {
        const batch = result(d, label).batchId;
        assert(batchIds.includes(batch), `No durable publication notice for ${label}: ${JSON.stringify(notices.items)}`);
      }
    },
    async *A() {
      yield* native(marked(read(x), 'A-read-x'));
      yield* native(marked(edit(x, 'request=old', 'request=first'), 'A-draft-x'));
      yield* native(marked(read(outside), 'A-read-outside'));
      yield* native(marked(edit(outside, 'outside-unchanged', 'outside=first'), 'A-draft-outside'));
      await arrived(d, 'before-first-batch');
      await arrived(d, 'B-draft');
      await d.until('native wait entered', () => [...d.calls.values()].some(entry => entry.step.label === 'coordinator-waits-for-native-jobs') || undefined);
      observed('checkpoint-does-not-land', original, 'other\n', outside0);
      assertFiles(f, 'shared-drafts-before-publication', branchRoot, { [x]: value('first'), [y]: 'B private\n', [outside]: outside1 });
      unchangedGit(f, 'before-publication', initial);
      publication(yield* snapshot(f, handoff('A-first', 'ready', { paths: [x, outside] })), [x, outside]);
      observed('first-two-file-batch', value('first'), 'other\n', outside1);
      assertFiles(f, 'peer-draft-still-mounted', branchRoot, { [y]: 'B private\n' });
      unchangedGit(f, 'after-first-batch', initial);
      yield* native(marked(read(outside), 'A-read-second'));
      yield* native(marked(edit(outside, 'outside=first', 'outside=second'), 'A-draft-second'));
      publication(yield* snapshot(f, handoff('A-second', 'ready', { paths: [outside] })), [outside]);
      observed('second-ready-batch', value('first'), 'other\n', outside2);
      yield* native(marked(read(x), 'A-read-before-seal'));
      yield* native(marked(edit(x, 'request=first', 'request=sealed'), 'A-draft-final'));
      const sealed = publication(yield* snapshot(f, sealA), [x], true);
      assert.equal(sealed.attemptId, attemptA);
      observed('sealed-batch', value('sealed'), 'other\n', outside2);
      const own = yield* snapshot(f, receipt(attemptA, 'A-seal', 'sealed-own-history'));
      assert.equal(object(object(own.receipt).result).batchId, sealed.batchId);
      await arrived(d, 'B-final');
      observed('successor-after-seal', value('successor'), 'B private\n', outside2);
      assert.deepEqual(yield* run(marked(sealA, 'sealed-same-payload')), sealed);
      rejected(yield marked({ ...sealA, args: { ...sealA.args, summary: 'Different verified summary' } }, 'sealed-other-payload'), /KEY_REUSED/);
      rejected(yield handoff('sealed-new-key', 'ready', { paths: [x] }), /closed|sealed|no longer/i);
      observed('historical-replay-did-not-write', value('successor'), 'B private\n', outside2);
    },
    async *B() {
      yield* native(marked(read(y), 'B-read-y'));
      yield* native(marked(edit(y, 'other', 'B private'), 'B-draft'));
      await arrived(d, 'sealed-own-history');
      // The live coordinator and original session can see A's receipt; B cannot.
      rejected(yield receipt(attemptA, 'A-seal', 'B-unrelated-receipt'), /Receipt access denied/i);
      assert.match(yield* native(marked(read(x), 'B-read-published')), /request=sealed/);
      yield* native(marked(edit(x, 'request=sealed', 'request=successor'), 'B-draft-successor'));
      const finishedBatch = publication(yield* snapshot(f, handoff('B-final', 'submit', { paths: [x, y] })), [x, y], true);
      assert.equal(finishedBatch.previousRev, result(d, 'A-seal').publishedRev);
      assert.deepEqual(finishedBatch.attemptIds, [finishedBatch.attemptId]);
    },
  });
  try { await rpc(d, prompt); }
  finally { d.stop(); }
  observed('original-after-launch', value('successor'), 'B private\n', outside2);
  const final = unchangedGit(f, 'after-last-batch', initial);
  assert.match(string(final.unstaged), /\+request=successor/);
  assert.match(string(final.unstaged), /\+outside=second/);
}
