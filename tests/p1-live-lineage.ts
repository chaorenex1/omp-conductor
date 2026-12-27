import { strict as assert } from 'node:assert';
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { call, read, rpc, write, type Driver, type Fixture } from './p0-driver.ts';
import {
  arrived, assertFiles, board, branches, dispatch, finished, group, handoff, launch, marked, native, object, prompt,
  publication, reportOnly, run, scripted, snapshot, string, wait, workspaceProvider,
} from './p1-live-driver.ts';
import { observeViews } from './p1-live-sync.ts';
import { commitWorktree } from './p2-live-git.ts';

const removed = 'src/remove-text.txt', moved = 'src/old-name.txt', destination = 'src/user-name.txt';
const binary = 'src/binary.dat', safe = 'src/kept.txt', sameAnchor = 'src/anchor.txt';
const operator = 'unclaimed-view-user-content.txt';
const offlineFile = 'user-offline.txt', offlineBytes = 'actual user input added during shutdown\n';
const baseText = 'stock\n', kept = 'independent team draft\n';
const binaryBase = '\u0000base\u0001', binaryTeam = '\u0000team\u0002', binaryUser = '\u0000user\u0003';
const base = { [removed]: baseText, [moved]: baseText, [binary]: binaryBase, [safe]: baseText, [sameAnchor]: '起止\n' };
const authored = { [removed]: 'remove conflict\n', [moved]: 'old path draft\n', [binary]: binaryTeam,
  [safe]: kept, [sameAnchor]: '起團止\n' };
const updated = { [removed]: null, [moved]: null, [destination]: 'operator rename\n', [binary]: binaryUser, [sameAnchor]: '起用止\n' };
const groupId = 'paused-reader';

// T-A57,67,68: stable external changes survive a paused view, closure of the owner, and opening both old and fresh views.
export async function lineage(f: Fixture) {
  for (const [path, bytes] of Object.entries(base)) writeFileSync(join(f.cwd, path), bytes);
  const paths = Object.keys(base);
  f.git('add', '--', ...paths);
  f.git('commit', '-qm', 'input lineage fixture baseline', '--only', '--', ...paths);
  const original = f.gitState('lineage-parent');
  const verify = Promise.withResolvers<void>();
  let firstEpoch: unknown;
  const d: Driver = scripted(f, {
    async *Main() {
      yield* native(launch('TraceUserLineage', 'Prefer actual user objects and publish only the independent team delta.', 'lineage-launch'));
      await finished(d, 'Coordinator');
    },
    async *Coordinator() {
      yield* run(group('author', { memberNames: ['PrepareTeamLineage'] }));
      yield* run(group(groupId, { memberNames: ['OpenPausedView', 'ReadResumedGroup'] }));
      yield* native(dispatch('lineage-dispatch', [
        { actor: 'A', name: 'PrepareTeamLineage' }, { actor: 'P', name: 'OpenPausedView' },
      ]));
      await arrived(d, 'lineage-team-draft');
      await arrived(d, 'lineage-reader-complete');
      const provider = workspaceProvider(f, 'lineage-provider');
      firstEpoch = provider.epoch;
      const roots = object(provider.views);
      const author = string(object(roots.author).cwd);
      const reader = string(object(roots[groupId]).cwd);
      assert.equal(new Set([f.cwd, author, reader]).size, 3);
      const plan = yield* snapshot(f, board('before-paused-input-transition'));
      yield* run(call('group', { action: 'pause', groupId, planRev: branches(plan, groupId).planRev }, 'pause-mounted-reader'));
      assertFiles(f, 'original-before-external-conflicts', f.cwd, base);
      assertFiles(f, 'lineage-private-byte-preimages', author, authored);
      unlinkSync(join(f.cwd, removed));
      renameSync(join(f.cwd, moved), join(f.cwd, destination));
      writeFileSync(join(f.cwd, destination), updated[destination]!);
      writeFileSync(join(f.cwd, binary), Buffer.from(binaryUser));
      writeFileSync(join(f.cwd, sameAnchor), updated[sameAnchor]!);
      await observeViews(f, 'paused-and-author-views-adopt-actual-user-objects', [author, reader], updated);
      assertFiles(f, 'author-unrelated-private-draft-survives', author, { [safe]: kept });
      assertFiles(f, 'paused-view-does-not-see-author-private-draft', reader, { [safe]: baseText });
      for (const root of [f.cwd, author, reader]) assert.deepEqual(readFileSync(join(root, binary)), Buffer.from(binaryUser));
      verify.resolve();
      await finished(d, 'A');
      await finished(d, 'P');
      yield* native(wait('lineage-jobs-terminal'));
      assertFiles(f, 'handoff-does-not-resurrect-user-objects', f.cwd, { ...updated, [safe]: kept });
      writeFileSync(join(author, operator), 'non-team mount input\n');
      assertFiles(f, 'view-only-input-has-not-written-itself-back', f.cwd, { [operator]: null });
      assertFiles(f, 'view-only-input-was-not-shared', reader, { [operator]: null });
    },
    async *A() {
      for (const [path, bytes] of Object.entries(authored)) {
        if (path !== binary) yield* native(read(path));
        yield* native(marked(write(path, bytes), path === sameAnchor ? 'lineage-team-draft' : `lineage-draft-${path}`));
      }
      await verify.promise;
      publication(yield* snapshot(f, handoff('lineage-independent-team-handoff', 'submit', { paths: [safe] })), [safe], true);
    },
    async *P() {
      assert.match(yield* native(marked(read(removed), 'lineage-reader-before-pause')), /stock/);
      reportOnly(yield* snapshot(f, handoff('lineage-reader-complete', 'submit')));
    },
  });
  try { await rpc(d, prompt); }
  finally { verify.resolve(); d.stop(); }

  const offline = 'latest saved while no owner was running\n';
  writeFileSync(join(f.cwd, destination), 'first offline save\n');
  writeFileSync(join(f.cwd, destination), offline);
  writeFileSync(join(f.cwd, offlineFile), offlineBytes);
  // No delivery or message acknowledgment occurred before this new owner starts.
  const resumed: Driver = scripted(f, {
    async *Main() {
      yield* native(launch('ResumeUserLineage', 'Continue the previous unfinished user-lineage goal and inspect the latest real inputs.', 'resume-lineage'));
      await finished(resumed, 'Coordinator');
    },
    async *Coordinator() {
      const old = yield* snapshot(f, board('resumed-paused-group'));
      assert.equal(branches(old, groupId).state, 'paused');
      yield* run(call('group', { action: 'resume', groupId, planRev: branches(old, groupId).planRev }, 'resume-old-mounted-group'));
      yield* run(group('new-reader', { memberNames: ['ReadNewGroup'] }));
      yield* native(dispatch('dispatch-reopened-and-new-views', [
        { actor: 'Old', name: 'ReadResumedGroup' }, { actor: 'New', name: 'ReadNewGroup' },
      ]));
      await finished(resumed, 'Old');
      await finished(resumed, 'New');
      yield* native(wait('lineage-resumed-jobs-terminal'));
      const provider = workspaceProvider(f, 'lineage-resumed-provider');
      assert(Number(provider.epoch) > Number(firstEpoch));
      const views = object(provider.views);
      const roots = [groupId, 'new-reader'].map(id => string(object(views[id]).cwd));
      for (const root of roots) assertFiles(f, 'post-restart-mounted-bytes', root, {
        ...updated, [safe]: kept, [destination]: offline, [offlineFile]: offlineBytes, [operator]: null,
      });
      const delivery = yield* commitWorktree('Commit verified user lineage', 'commit-resumed-lineage');
      assert.equal(delivery.parent, original.head);
    },
    async *Old() { yield* firstRead('old'); },
    async *New() { yield* firstRead('new'); },
  });
  function* firstRead(label: string) {
    assert.match(yield* native(marked(read(destination), `${label}-relative-first-read`)), /latest saved while no owner was running/);
    reportOnly(yield* snapshot(f, handoff(`${label}-offline-input-read`, 'submit')));
  }
  try { await rpc(resumed, prompt); }
  finally { resumed.stop(); }
  const final = f.gitState('lineage-single-Git-commit');
  assert.equal(f.git('rev-list', '--parents', '-1', 'HEAD').trim(), `${final.head} ${original.head}`);
  assert.equal(f.git('show', `HEAD:${offlineFile}`), offlineBytes);
  assert.equal(f.git('ls-tree', '--name-only', 'HEAD', '--', operator).trim(), '');
  assert.equal(f.git('show', `HEAD:${destination}`), offline);
  assert.deepEqual(Buffer.from(f.git('show', `HEAD:${binary}`)), Buffer.from(binaryUser));
  assert.equal(f.git('ls-tree', '--name-only', 'HEAD', '--', removed, moved).trim(), '');
}
