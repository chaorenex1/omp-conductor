import { strict as assert } from 'node:assert';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { edit, optional, original, outside, read, rpc, variant, write, x, y, type Driver, type Fixture } from './p0-driver.ts';
import {
  arrived, assertFiles, board, dispatch, execution, finished, group, handoff, launch, marked, native, object, prompt,
  publication, rejected, rows, run, scripted, snapshot, string, wait, workspaceProvider,
} from './p1-live-driver.ts';

export async function observeViews(f: Fixture, label: string, roots: readonly string[], expected: Record<string, string | null>, budget = 1000) {
  const started = performance.now();
  do {
    if (roots.every(root => Object.entries(expected).every(([path, bytes]) =>
      (optional(join(root, path))?.toString() ?? null) === bytes))) {
      const elapsed = performance.now() - started;
      assert(elapsed <= budget, `${label}: took ${elapsed} ms to open the new bytes`);
      f.evidence.note('mounts-read-current', { label, elapsed, paths: Object.keys(expected) });
      for (const root of roots) assertFiles(f, label, root, expected);
      return;
    }
    await delay(15);
  } while (performance.now() - started <= budget);
  for (const root of roots) assertFiles(f, label, root, expected);
  assert.fail(`${label}: views did not update within ${budget} ms`);
}

const shift = (value: string) => original.replace('request=old', `request=${value}`);
const external1 = shift('one'), external2 = shift('two');
const teamOutside = 'outside=team\n';
const watched = 'added/watch.txt', moved = 'added/moved.txt';
const scratch = 'added/.atomic.tmp';
const source = 'publish', consumer = 'observe', idle = 'idle';

// T-A64,65,69–71: prove sync by reopening real mount paths without a new RPC tool request.
export async function crossGroupSync(f: Fixture) {
  const proceed = Promise.withResolvers<void>();
  const afterForward = Promise.withResolvers<void>();
  const firstHandoff = Promise.withResolvers<void>(), nextHandoff = Promise.withResolvers<void>();
  const privateY = 'source private\n', privateVariant = 'consumer private\n';
  const initialVariant = 'export const branchValue = "baseline-p0";\n';
  const notices = new Map<string, Set<string>>();
  const actorNotices = (actor: string) => notices.get(actor) ?? new Set<string>();
  const forwarded = `IRC relay: please reopen ${x} before editing.`;
  let relayObserved = false;
  const fileNotice = (path: string) => `文件有变化：${path}`;
  const outsideWrite = (program: string, ...args: string[]) => f.execute(f.node, ['-e', `const fs=require('node:fs');${program}`, ...args], f.cwd);
  const d: Driver = scripted(f, {
    async *Main() {
      yield* native(launch('BranchSyncLead', 'Observe real input across independent workspaces and retain unsubmitted drafts.'));
      await finished(d, 'Coordinator');
      yield* snapshot(f, board('sync-main-final'));
    },
    async *Coordinator() {
      const tasks = [{ actor: 'A', name: 'PublishSelectedFile' }, { actor: 'B', name: 'RefreshExternalFile' }, { actor: 'I', name: 'OpenIdleView' }];
      for (const [i, name] of [source, consumer, idle].entries()) yield* run(group(name, { memberNames: [tasks[i]!.name] }));
      yield* native(dispatch('sync-dispatch', tasks));
      await arrived(d, 'A-prepared-selected-file');
      await arrived(d, 'B-old-read');
      await finished(d, 'I');
      const status = workspaceProvider(f, 'sync-provider');
      const views = object(status.views);
      const roots = [source, consumer, idle].map(id => string(object(views[id]).cwd));
      assert.equal(new Set([f.cwd, ...roots]).size, 4);
      const [a, b, idleRoot] = roots as [string, string, string];
      assertFiles(f, 'draft-separation-A', a, { [y]: privateY, [variant]: initialVariant });
      assertFiles(f, 'draft-separation-B', b, { [y]: 'other\n', [variant]: privateVariant });
      assertFiles(f, 'idle-has-no-drafts', idleRoot, { [y]: 'other\n', [variant]: initialVariant });
      const before = yield* snapshot(f, board('before-independent-real-events'));
      const teamsBefore = rows(before.executions).map(row => [row.executionId, row.status]);
      const bytes = 'a'.repeat(4096), changed = 'b'.repeat(4096), replaced = 'c'.repeat(4096);
      outsideWrite(`fs.mkdirSync('added'); fs.writeFileSync(process.argv[1], process.argv[2]);`, watched, bytes);
      await observeViews(f, 'external-create-in-new-directory', roots, { [watched]: bytes });
      outsideWrite(`fs.writeFileSync(process.argv[1], process.argv[2]);`, watched, changed);
      await observeViews(f, 'external-rewrite', roots, { [watched]: changed });
      outsideWrite(`fs.writeFileSync(process.argv[1], process.argv[3]); fs.renameSync(process.argv[1],process.argv[2]);`, scratch, watched, replaced);
      await observeViews(f, 'external-atomic-replacement', roots, { [watched]: replaced, [scratch]: null });
      outsideWrite(`fs.renameSync(process.argv[1], process.argv[2]);`, watched, moved);
      await observeViews(f, 'external-rename-both-paths', roots, { [watched]: null, [moved]: replaced });
      outsideWrite(`fs.unlinkSync(process.argv[1]);`, moved);
      await observeViews(f, 'external-delete', roots, { [moved]: null });
      // T-A70 negative controls run between genuine model turns; do not treat absence in a board page as routing evidence.
      outsideWrite(`const [p,t]=process.argv.slice(1); const b=fs.readFileSync(p); fs.utimesSync(p,1,1); fs.writeFileSync(p,b);
        fs.writeFileSync(t,b); fs.renameSync(t,p);`, x, 'sync-scratch.tmp');
      await delay(300);
      const unchanged = yield* snapshot(f, board('unchanged-hash-after-event-reconciliation'));
      assert.deepEqual(rows(unchanged.executions).map(row => [row.executionId, row.status]), teamsBefore);
      assert(!actorNotices('Coordinator').has(fileNotice(x)), 'Identity or metadata change was reported as content');
      outsideWrite(`const [p,b]=process.argv.slice(1); const s=fs.statSync(p); fs.writeFileSync(p,b); fs.utimesSync(p,s.atime,s.mtime);`, x, external1);
      await observeViews(f, 'same-length-and-mtime-new-bytes', roots, { [x]: external1 });
      f.git('add', '--', x);
      const stage = f.gitState('external-index-only');
      assert.equal(f.git('show', `:${x}`), external1);
      firstHandoff.resolve();
      await arrived(d, 'A-only-selected-file');
      await observeViews(f, 'silent-team-echo-all-views', [f.cwd, ...roots], { [outside]: teamOutside });
      await delay(300);
      yield* snapshot(f, board('after-team-echo-before-user-save'));
      assert(!actorNotices('Coordinator').has(fileNotice(outside)), 'Team writeback generated an external file notice');
      outsideWrite(`fs.writeFileSync(process.argv[1], 'intermediate\\n'); fs.writeFileSync(process.argv[1], process.argv[2]);`, outside, 'outside-unchanged\n');
      await observeViews(f, 'external-restore-historical-bytes', roots, { [outside]: 'outside-unchanged\n' });
      outsideWrite(`fs.writeFileSync(process.argv[1],process.argv[2]);`, x, external2);
      await observeViews(f, 'latest-user-write-with-no-tool', roots, { [x]: external2 });
      assertFiles(f, 'source-still-owns-its-private-draft', a, { [y]: privateY, [variant]: initialVariant });
      assertFiles(f, 'consumer-still-owns-its-private-draft', b, { [y]: 'other\n', [variant]: privateVariant });
      nextHandoff.resolve();
      await arrived(d, 'A-selected-second-file');
      assertFiles(f, 'second-batch-landed-immediately', f.cwd, { [y]: privateY });
      // Do not wait for notifications or stabilization before the next external save.
      outsideWrite(`fs.writeFileSync(process.argv[1], 'transient user write\\n'); fs.writeFileSync(process.argv[1], 'other\\n');`, y);
      await observeViews(f, 'writeback-plus-immediate-user-revert-converges', roots, { [y]: 'other\n' });
      const finalGit = f.gitState('sync-did-not-touch-index-or-head');
      assert.equal(finalGit.indexBytes, stage.indexBytes);
      assert.equal(finalGit.head, stage.head);
      for (let i = 0; i < 10 && ![x, outside, y].every(path => actorNotices('Coordinator').has(fileNotice(path))); i++) {
        await delay(70);
        yield* run(board(`notice-inbox-${i}`));
      }
      assert(actorNotices('Coordinator').has(fileNotice(x)), 'Coordinator did not receive the exact path-only content notice');
      assert(actorNotices('Coordinator').has(fileNotice(outside)), 'External restore matching historical bytes was wrongly suppressed');
      assert(actorNotices('Coordinator').has(fileNotice(y)), 'The immediately following operator save was mistaken for a writeback echo');
      assert([...actorNotices('Coordinator')].some(line => line.includes(watched) && line.includes(moved)), 'Rename must report both endpoints');
      proceed.resolve();
      await arrived(d, 'B-stale-write-denied');
      assert.equal(actorNotices('B').size, 0, 'The expert received a direct system file notice before forwarding');
      const roster = yield* snapshot(f, board('sync-recipient-roster'));
      const member = object(execution(roster, 'RefreshExternalFile').active);
      yield* native(marked(write(string(member.address), forwarded), 'coordinator-forwards-only-x-by-irc'));
      afterForward.resolve();
      await finished(d, 'A');
      await finished(d, 'B');
      yield* native(wait('sync-native-jobs-terminal'));
      assert(relayObserved, 'The direct native IRC request did not appear in the existing expert’s model input');
      assert.equal(actorNotices('B').size, 0, 'The expert received a direct system file notice');
      assert.equal(actorNotices('A').size, 0);
      assert.equal(actorNotices('I').size, 0);
    },
    async *A() {
      yield* native(read(y));
      yield* native(write(y, privateY));
      yield* native(read(outside));
      yield* native(marked(write(outside, teamOutside), 'A-prepared-selected-file'));
      await firstHandoff.promise;
      publication(yield* snapshot(f, handoff('A-only-selected-file', 'ready', { paths: [outside] })), [outside]);
      await nextHandoff.promise;
      assert.match(yield* native(marked(read(y), 'A-private-readback')), /source private/);
      publication(yield* snapshot(f, handoff('A-selected-second-file', 'submit', { paths: [y] })), [y], true);
    },
    async *B() {
      yield* native(read(variant));
      yield* native(write(variant, privateVariant));
      assert.match(yield* native(marked(read(x), 'B-old-read')), /request=old/);
      await proceed.promise;
      rejected(yield marked(write(x, shift('stale')), 'B-stale-write-denied'), /stale|changed|re.?read/i);
      assertFiles(f, 'stale-write-left-disk-alone', f.cwd, { [x]: external2 });
      await afterForward.promise;
      assert.match(yield* native(marked(read(x), 'B-reopens-current-mount')), /request=two/);
      yield* native(marked(edit(x, 'response=old', 'response=consumer'), 'B-writes-fresh-local-interval'));
      publication(yield* snapshot(f, handoff('B-refreshed-result', 'submit', { paths: [x] })), [x], true);
    },
    async *I() {
      yield* native(marked(read(x), 'idle-first-open'));
      yield* run(handoff('idle-inspection', 'submit'));
    },
  }, turn => {
    const all = actorNotices(turn.actor);
    notices.set(turn.actor, all);
    for (const text of [turn.text, ...turn.wire.instructions]) {
      if (!relayObserved && turn.actor === 'B' && text.includes(forwarded)) {
        relayObserved = true;
        appendFileSync(join(f.evidence.dir, 'model.jsonl'), `${JSON.stringify({ actor: turn.actor, turn: turn.index,
          text: forwarded, input: text, source: 'native-irc' })}\n`);
      }
      for (const line of text.split(/\r?\n/).filter(line => line.startsWith('文件有变化：'))) {
        assert.match(line, /^文件有变化：[\w./-]+(?:, [\w./-]+)*$/u);
        assert.equal(turn.actor, 'Coordinator', 'Unexpected direct system file notice to a non-coordinator');
        if (all.has(line)) continue;
        all.add(line);
        appendFileSync(join(f.evidence.dir, 'model.jsonl'), `${JSON.stringify({ actor: turn.actor, turn: turn.index,
          text: line, input: text })}\n`);
      }
    }
  });
  try { await rpc(d, prompt); }
  finally { firstHandoff.resolve(); nextHandoff.resolve(); proceed.resolve(); afterForward.resolve(); d.stop(); }
  assertFiles(f, 'real-bytes-after-fresh-expert-edit', f.cwd, {
    [x]: external2.replace('response=old', 'response=consumer'), [y]: 'other\n', [variant]: initialVariant,
  });
}
