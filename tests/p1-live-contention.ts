import { strict as assert } from 'node:assert';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { read, rpc, shell, write, type Driver, type Fixture } from './p0-driver.ts';
import {
  arrived, assertFiles, board, dispatch, finished, group, handoff, launch, marked, native, object, payload, prompt,
  publication, run, scripted, snapshot, string, wait, workspaceProvider,
} from './p1-live-driver.ts';
import { observeViews } from './p1-live-sync.ts';

const path = 'src/late-writer.txt', local = 'src/held-view-draft.txt';
const base = '0123456789\n', user = '0123WXYZ89\n', merged = '01ABWXYZ89\n';
const localBase = 'unchanged\n', localDraft = 'separate draft in busy view\n';

// T-A66/T-A72: an OS-level handle with the old bytes must not block another branch.
export async function contention(f: Fixture) {
  writeFileSync(join(f.cwd, path), base);
  writeFileSync(join(f.cwd, local), localBase);
  const lateWriter = 'late-writer.cjs';
  writeFileSync(join(f.cwd, lateWriter), `const fs = require('node:fs');
const http = require('node:http');
const fd = fs.openSync(${JSON.stringify(path)}, 'r+');
const old = fs.readFileSync(fd, 'utf8');
if (old !== ${JSON.stringify(base)}) throw new Error('writer did not keep the old input');
const address = new URL(process.argv[2]);
address.searchParams.set('pid', process.pid);
http.get(address, response => {
  response.resume();
  response.on('end', () => {
    if (response.statusCode !== 200) process.exitCode = 1;
    else fs.writeSync(fd, Buffer.from('ABCD'), 0, 4, 2);
    fs.closeSync(fd);
  });
}).on('error', error => { console.error(error); process.exitCode = 1; });
`);
  f.git('add', '--', path, local, lateWriter);
  f.git('commit', '-qm', 'Late writer fixture', '--only', '--', path, local, lateWriter);
  const before = f.gitState('before-held-writer');
  const held = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const tryOld = Promise.withResolvers<void>();
  let busyRoot = '', freeRoot = '';
  const d: Driver = scripted(f, {
    async *Main() {
      yield* native(launch('ConvergeLateWriter', 'Keep an OS handle open across an external edit and verify user-first replay.'));
      await finished(d, 'Coordinator');
    },
    async *Coordinator() {
      yield* run(group('free', { memberNames: ['ObserveIndependentInput'] }));
      yield* run(group('busy', { memberNames: ['HoldOldFilesystemHandle', 'RejectBusyStaleSelection'] }));
      yield* native(dispatch('hold-writer-dispatch', [
        { actor: 'A', name: 'ObserveIndependentInput' },
        { actor: 'B', name: 'HoldOldFilesystemHandle' },
        { actor: 'C', name: 'RejectBusyStaleSelection' },
      ]));
      await held.promise;
      const status = workspaceProvider(f, 'hold-writer-provider');
      const views = object(status.views);
      busyRoot = string(object(views.busy).cwd);
      freeRoot = string(object(views.free).cwd);
      assert.equal(new Set([f.cwd, busyRoot, freeRoot]).size, 3);
      writeFileSync(join(f.cwd, path), user);
      await observeViews(f, 'free-view-updates-with-held-writer', [freeRoot], { [path]: user, [local]: localBase });
      assertFiles(f, 'busy-view-still-keeps-old-preimage', busyRoot, { [path]: base, [local]: localDraft });
      tryOld.resolve();
      const attempt = await arrived(d, 'busy-old-selection');
      if (attempt.error) assert.match(attempt.text, /busy|stale|drain|pending|handle|checkpoint/i);
      else {
        const rejection = payload(attempt);
        assert.equal(rejection.state, 'aborted');
        assert.match(string(rejection.code), /BUSY|STALE|WRITERS_PENDING|NEEDS_SYNC/);
      }
      assertFiles(f, 'busy-selection-did-not-override-user', f.cwd, { [path]: user, [local]: localBase });
      release.resolve();
      await arrived(d, 'late-writer-job-finished');
      // No expert RPC proceeds until the physical mount, not merely board intent, has rebased the late write.
      await observeViews(f, 'released-writer-replays-only-the-disjoint-team-bytes', [busyRoot], { [path]: merged, [local]: localDraft }, 4000);
      yield* snapshot(f, board('late-writer-view-converged'));
      await finished(d, 'A');
      await finished(d, 'B');
      await finished(d, 'C');
      yield* native(wait('late-writer-native-jobs-terminal'));
      await observeViews(f, 'real-merged-value-reaches-independent-view', [freeRoot, f.cwd], { [path]: merged, [local]: localDraft });
    },
    async *A() {
      assert.match(yield* native(read(path)), /0123456789/);
      yield* snapshot(f, handoff('initial-independent-read', 'submit'));
    },
    async *B() {
      await arrived(d, 'C-private-draft');
      assert.match(yield* native(marked(read(path), 'writer-old-read')), /0123456789/);
      yield* native(marked(shell(`node ${lateWriter} '${d.server.url}hold'`), 'late-writer-job-finished'));
      await arrived(d, 'late-writer-view-converged');
      assert.match(yield* native(marked(read(path), 'writer-rereads-merged-interval')), /01ABWXYZ89/);
      publication(yield* snapshot(f, handoff('late-writer-merged-handoff', 'submit', { paths: [path] })), [path], true);
    },
    async *C() {
      yield* native(read(local));
      yield* native(marked(write(local, localDraft), 'C-private-draft'));
      await tryOld.promise;
      yield handoff('busy-old-selection', 'ready', { paths: [local] });
      await arrived(d, 'late-writer-view-converged');
      publication(yield* snapshot(f, handoff('C-fresh-selection', 'submit', { paths: [local] })), [local], true);
    },
  });
  d.hold = async pid => {
    f.evidence.note('filesystem-writable-handle-held', { pid });
    held.resolve();
    await release.promise;
    return new Response('release');
  };
  try { await rpc(d, prompt); }
  finally { release.resolve(); tryOld.resolve(); d.stop(); }
  assertFiles(f, 'late-write-worktree-handoffs', f.cwd, { [path]: merged, [local]: localDraft });
  const after = f.gitState('late-write-no-Git-commit');
  assert.equal(after.head, before.head);
  assert.equal(after.indexBytes, before.indexBytes);
}
