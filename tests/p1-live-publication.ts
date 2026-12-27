import { strict as assert } from 'node:assert';
import { call, edit, outside, read, rpc, x, y, type Driver, type Fixture } from './p0-driver.ts';
import {
  arrived, assertFiles, board, dispatch, finished, group, handoff, launch, marked, native, object, project, prompt,
  publication, receipt, rejected, reportOnly, result, run, scripted, snapshot, string, unchangedGit, wait, workspaceProvider,
} from './p1-live-driver.ts';
import { observeViews } from './p1-live-sync.ts';

// A ready batch lands before the author's private draft or any Git decision.
export async function automaticPublication(f: Fixture) {
  const initial = f.gitState('publication-before');
  const value = 'request=published\nresponse=old\n';
  const privateOutside = 'outside=private\n';
  const sharedY = 'B published\n';
  const send = handoff('A-ready', 'ready', { paths: [x] });
  const close = Promise.withResolvers<void>();
  const d: Driver = scripted(f, {
    async *Main() {
      yield* native(launch('PublicationLead', 'Land two selected results, retain private work and do not commit Git.'));
      await finished(d, 'Coordinator');
      yield* native(wait('publication-coordinator-exit'));
      const final = yield* snapshot(f, board('main-after-not-committed'));
      assert.deepEqual(final.tickets, [], 'Native dispatch must not create ticket records');
    },
    async *Coordinator() {
      yield* run(project('create', { text: prompt, source: 'startup', constraints: ['Do not commit Git.'] }));
      yield* run(group('author', { memberNames: ['PublishRequest'] }));
      yield* run(group('peer', { memberNames: ['PublishResponse'] }));
      yield* native(dispatch('dispatch-pair', [
        { actor: 'A', name: 'PublishRequest', task: 'Edit the request and submit only that path.' },
        { actor: 'B', name: 'PublishResponse', task: 'Observe the published request and submit the separate response file.' },
      ]));
      await arrived(d, 'A-ready');
      await arrived(d, 'B-read-published');
      const provider = workspaceProvider(f, 'publication-provider');
      const views = object(provider.views);
      const author = string(object(views.author).cwd), peer = string(object(views.peer).cwd);
      assert.equal(new Set([author, peer, f.cwd]).size, 3);
      const a = result(d, 'A-ready');
      const historical = yield* snapshot(f, receipt(string(a.attemptId), 'A-ready', 'coordinator-historical'));
      assert.equal(object(object(historical.receipt).result).batchId, a.batchId);
      assertFiles(f, 'author-retains-unsubmitted-draft', author, { [x]: value, [outside]: privateOutside });
      await observeViews(f, 'peer-and-worktree-see-only-selected-bytes', [peer, f.cwd], { [x]: value, [outside]: 'outside-unchanged\n' });
      unchangedGit(f, 'ready-keeps-index-and-ref', initial);
      await arrived(d, 'A-replay-after-peer-handoff');
      close.resolve();
      await finished(d, 'A');
      await finished(d, 'B');
      yield* native(wait('publication-native-jobs-terminal'));
      const complete = yield* snapshot(f, project('complete', { revision: 1 }));
      assert.equal(object(complete.completion).revision, 1);
      yield* snapshot(f, call('supervise', { action: 'report', summary: 'Worktree handoffs verified without committing.',
        evidence: ['Both selected results are present; the unsubmitted draft is not.'], next: 'Retain the working tree.',
        git: { state: 'not_committed' } }, 'publication-report'));
    },
    async *A() {
      yield* native(read(x));
      yield* native(edit(x, 'request=old', 'request=published'));
      yield* native(read(outside));
      yield* native(edit(outside, 'outside-unchanged', 'outside=private'));
      const first = publication(yield* snapshot(f, send), [x]);
      await arrived(d, 'B-handoff');
      assert.deepEqual(yield* run(marked(send, 'A-replay-after-peer-handoff')), first);
      await close.promise;
      reportOnly(yield* snapshot(f, handoff('A-final', 'submit', { paths: [] })));
      rejected(yield marked({ ...send, args: { ...send.args, summary: 'Different summary' } }, 'ready-other-payload'), /KEY_REUSED/);
      rejected(yield handoff('closed-new-key', 'ready', { paths: [x] }), /closed|no longer/i);
    },
    async *B() {
      await arrived(d, 'A-ready');
      assert.match(yield* native(marked(read(x), 'B-read-published')), /request=published/);
      rejected(yield receipt(string(result(d, 'A-ready').attemptId), 'A-ready', 'B-unrelated-receipt'), /Receipt access denied/i);
      yield* native(read(y));
      yield* native(edit(y, 'other', 'B published'));
      publication(yield* snapshot(f, handoff('B-handoff', 'submit', { paths: [y] })), [y], true);
    },
  });
  try { await rpc(d, prompt); }
  finally { close.resolve(); d.stop(); }
  assertFiles(f, 'original-after-not-committed', f.cwd, {
    [x]: value, [outside]: 'outside-unchanged\n', [y]: sharedY, 'user.txt': 'user-unstaged\n', 'untracked.txt': 'user-untracked\n',
  });
  assert.match(string(unchangedGit(f, 'after-not-committed', initial).unstaged), /\+request=published/);
}
