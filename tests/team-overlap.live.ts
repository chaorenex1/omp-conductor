import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { existsSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { installedPathInputs } from '../src/collaboration/sync-history.ts';
import type { Board } from '../src/planning/model.ts';
import { externalInputs, realInputs } from '../src/storage/input-history.ts';
import { processIdentity, processOwnerState } from '../src/storage/process-identity.ts';
import { revisionEntry } from '../src/storage/version-store.ts';
import { latestGitReport } from '../src/supervision/reports.ts';
import { readLedger } from '../src/workspace/checkpoints.ts';
import { readSavedBoard, savedGoal, stoppedBoard, type InstalledFixture } from './autonomous-team-evidence.ts';
import { liveRpc } from './autonomous-team-rpc.ts';
import { actorInput, expertRow, fixturePrompt, initializeGoal, inspectNative, lead, makeGroup, mountedWriters,
  nativeBatch, report } from './autonomous-team-scripted.ts';
import { summaryHarness, summaryRunner } from './autonomous-work-summary.ts';
import { edit, outside, x, y, type Driver, type Json } from './p0-driver.ts';
import { arrived, assertFiles, board, finished, handoff, marked, native, object, project, publication, rejected,
  result, rows, run, scripted, snapshot, string, unchangedGit, wait, workspaceProvider } from './p1-live-driver.ts';

const baseline = 'one=0; two=0; three=0\n';
const teamOverlap = 'one=3; two=0; three=0\n';
const peerOverlap = 'one=5; two=0; three=0\n';
const teamExternal = 'one=3; two=0; three=2\n';
const user = 'one=7; two=8; three=0\n';
const merged = 'one=7; two=8; three=2\n';
const safe = 'independent peer result\n';
const privateAuthor = 'independent author result\n';
const outsideBaseline = 'outside-unchanged\n';
const noCommit = 'Do not commit to Git.';
const firstKey = 'overlap-author-first-handoff';
const conflictKey = 'overlap-peer-attempt-conflicting-path';
const safeKey = 'overlap-peer-handoff-independent-path';
const lastKey = 'overlap-author-handoff-independent-path';
const sha = (bytes: string) => createHash('sha256').update(bytes).digest('hex');

type Member = { executionId: string; attemptId: string; groupId: string; cwd: string; nativeJob: Json };

function* drain(label: string) {
  for (let i = 0; i < 5; i++) {
    const answer = yield* native(wait(`${label}-${i}`));
    if (!/## Still Running|Wait interrupted by message\./.test(answer)) return;
  }
  assert.fail(`${label}: native jobs did not settle`);
}

function writeIdentity(f: InstalledFixture) {
  const { ino, mtimeNs } = statSync(join(f.cwd, x), { bigint: true });
  return { inode: String(ino), modifiedNs: String(mtimeNs) };
}

function checkConflict(page: Json, target: Json, author: Member, peer: Member) {
  const event = rows(page.items).find(row => row.kind === 'conflict' && row.targetRev === target.treeRef &&
    object(row.conflict).relation === 'cross-group');
  assert(event, `No cross-group conflict for the published revision: ${JSON.stringify(page)}`);
  const conflict = object(event.conflict);
  assert.equal(event.groupId, peer.groupId);
  assert.equal(conflict.kind, 'overlap');
  assert.deepEqual(conflict.paths, [x]);
  assert.notEqual(conflict.baseRev, conflict.targetRev);
  assert.notEqual(conflict.external, true);
  const coordinates = rows(conflict.coordinates);
  assert.equal(coordinates.length, 1);
  for (const side of ['ours', 'theirs']) {
    const { start, end } = object(coordinates[0]?.[side]);
    assert.deepEqual([start, end], [4, 5]);
  }
  for (const [ref, bytes] of [['baseRef', baseline], ['oursRef', peerOverlap], ['theirsRef', teamOverlap]] as const) {
    const image = object(conflict[ref]);
    assert.equal(image.path, x);
    assert.equal(image.object, sha(bytes));
  }
  const sources = rows(conflict.contributors);
  assert.equal(sources.length, 2);
  for (const [side, origin, name, member] of [['ours', 'draft', 'RangePeer', peer], ['theirs', 'published', 'RangeAuthor', author]] as const) {
    const source = object(sources.find(row => row.side === side));
    assert.deepEqual([source.origin, source.member, source.groupId, source.executionId, source.attemptId, source.paths],
      [origin, name, member.groupId, member.executionId, member.attemptId, [x]]);
    string(source.revision);
    string(source.changeId);
    if (side === 'theirs') {
      assert.equal(source.revision, target.treeRef);
      assert.deepEqual(target.attemptIds, [member.attemptId]);
    }
  }
  return event;
}

async function confirmIndependentInstall(f: InstalledFixture, receiver: Member, receipt: Json) {
  using db = new Database(join(f.cwd, '.omp', 'conductor', 'state.db'), { readonly: true, strict: true });
  const target = string(receipt.treeRef);
  const observed = db.transaction(() => {
    const saved = savedGoal(db).board as unknown as Board;
    const tx = readLedger(saved, db, receiver.groupId);
    const checkpoint = tx?.state.checkpoint;
    if (!tx || !checkpoint) return;
    const { head, syncedRev, view } = tx.group;
    if (!head || checkpoint.head !== head || view?.cwd !== receiver.cwd || checkpoint.generation !== view.generation) return;
    const full = head === target && syncedRev === target;
    // An exact path can be installed while a different path keeps the group behind.
    if (!full && !installedPathInputs(tx, head, y).has(target)) return;
    const ws = saved.workspace!;
    const binding = { tree: string(ws.baselineId), rootIdentity: ws.rootIdentity };
    const published = revisionEntry(db, binding, target, y, ws.goalId);
    const installed = revisionEntry(db, binding, head, y, ws.goalId);
    assert(published?.fileId && installed?.fileId, `Missing file identity for ${y} at ${head} or ${target}`);
    assert.equal(published.object, sha(safe));
    assert.deepEqual([installed.object, installed.fileId], [published.object, published.fileId]);
    return { batchId: receipt.batchId, groupId: receiver.groupId, target, head, syncedRev, full,
      checkpoint: checkpoint.id, path: y, object: installed.object, fileId: installed.fileId };
  });
  const deadline = performance.now() + 8_000;
  do {
    const proof = observed();
    if (proof) {
      f.evidence.note('overlap-confirmed-independent-install', proof);
      return;
    }
    await Bun.sleep(25);
  } while (performance.now() < deadline);
  assert.fail(`${receiver.groupId} never confirmed installing ${y} from ${target}`);
}

async function overlap(f: InstalledFixture, kind: 'cross-group' | 'external') {
  const cross = kind === 'cross-group';
  const goal = fixturePrompt(`${cross ? 'Coordinate competing edits, preserve both drafts, and land only safe changes.' :
    'Implement the one and three fields while preserving all independent developer edits and verify the merged result.'} ${noCommit}`);
  writeFileSync(join(f.cwd, x), baseline);
  writeFileSync(join(f.cwd, summaryRunner), summaryHarness);
  f.git('add', '--', x, summaryRunner);
  f.git('commit', '-qm', 'Prepare installed overlap input');
  writeFileSync(join(f.cwd, 'user.txt'), 'user-staged\n');
  f.git('add', '--', 'user.txt');
  writeFileSync(join(f.cwd, 'user.txt'), 'user-unstaged\n');
  writeFileSync(join(f.cwd, 'untracked.txt'), 'user-untracked\n');
  const before = f.gitState('overlap-before-user-goal');
  const authors = {
    RangeAuthor: { path: x, bytes: cross ? teamOverlap : teamExternal, label: 'range-author-native-write' },
    RangePeer: { path: cross ? x : y, bytes: cross ? peerOverlap : safe, label: 'range-peer-native-write' },
  };
  const writers = mountedWriters(f, summaryRunner, authors);
  const members = new Map<string, Member>();
  const allowFirst = Promise.withResolvers<void>();
  const allowRetry = Promise.withResolvers<void>();
  const allowPeer = Promise.withResolvers<void>();
  const allowFinal = Promise.withResolvers<void>();
  let provider: { pid: number; identity: string; mountRoot: string } | undefined;
  let provenConflict: Json | undefined;
  const submitFirst = handoff(firstKey, cross ? 'ready' : 'submit', { paths: [x] });

  const d: Driver = scripted(f, {
    async *Main() {
      yield* native(lead());
      await finished(d, 'Coordinator');
      yield* drain('overlap-main-wait');
    },
    async *Coordinator() {
      const { revision } = yield* initializeGoal(f, goal, [noCommit]);
      yield* run(makeGroup('AuthorRangeView', ['RangeAuthor']));
      yield* run(makeGroup('PeerRangeView', ['RangePeer']));
      yield* native(nativeBatch('overlap-native-task', [
        ['RangeAuthor', cross ? 'Change one and keep a separate independent draft.' : 'Change one and three in the mounted file.'],
        ['RangePeer', cross ? 'Propose a competing one value and independently prepare a change to y.' : 'Prepare a private change to y and verify the merged x.'],
      ]));
      await arrived(d, 'overlap-author-reads-common-input');
      await arrived(d, 'overlap-peer-reads-common-input');
      const live = yield* snapshot(f, board('overlap-admitted-attempts'));
      assert.deepEqual(object(live.goalPlan).constraints, [noCommit]);
      const jobs = rows(object(live.jobActivity).items);
      const mounted = workspaceProvider(f, 'overlap-actual-provider');
      provider = { ...mounted, identity: processIdentity(mounted.pid) };
      for (const name of Object.keys(authors)) {
        const row = expertRow(live, name);
        const { executionId, attemptId, groupId, cwd } = row;
        const nativeJob = object(row.nativeJob);
        const member = { executionId: string(executionId), attemptId: string(attemptId), groupId: string(groupId), cwd: string(cwd), nativeJob };
        const job = object(jobs.find(item => item.executionId === member.executionId));
        const native = object(job.native);
        assert.equal(job.phase, 'admitted');
        assert.equal(job.runEpoch, mounted.epoch);
        assert.equal(job.group, groupId);
        assert.equal(job.attemptId, attemptId);
        assert.deepEqual({ id: string(native.id), generation: native.generation }, nativeJob);
        assert(Number.isSafeInteger(nativeJob.generation));
        members.set(name, member);
      }
      const author = members.get('RangeAuthor')!;
      const peer = members.get('RangePeer')!;
      assert.notEqual(author.cwd, peer.cwd);
      assert.notEqual(author.groupId, peer.groupId);
      assert.notEqual(author.attemptId, peer.attemptId);
      assert.notEqual(author.nativeJob.id, peer.nativeJob.id);
      await writers.observeOverlap(d, members, () => {
        assertFiles(f, 'overlap-author-held-prefix', author.cwd, { [x]: authors.RangeAuthor.bytes.slice(0, -1), [y]: 'other\n' });
        assertFiles(f, 'overlap-peer-held-prefix', peer.cwd, {
          [x]: cross ? peerOverlap.slice(0, -1) : baseline, [y]: cross ? 'other\n' : safe.slice(0, -1),
        });
        assertFiles(f, 'overlap-no-private-bytes-on-disk', f.cwd, { [x]: baseline, [y]: 'other\n', [outside]: outsideBaseline });
      });
      await arrived(d, 'overlap-author-draft-checked');
      await arrived(d, 'overlap-peer-draft-checked');
      if (cross) {
        assertFiles(f, 'cross-group-author-before-handoff', author.cwd, { [x]: teamOverlap, [y]: 'other\n', [outside]: privateAuthor });
        assertFiles(f, 'cross-group-peer-before-handoff', peer.cwd, { [x]: peerOverlap, [y]: safe, [outside]: outsideBaseline });
      } else {
        const args = ['-e', `require('node:fs').writeFileSync(${JSON.stringify(x)}, ${JSON.stringify(user)}); console.log(process.pid);`];
        const change = Bun.spawnSync([f.node, ...args], { cwd: f.cwd, env: f.env, stdout: 'pipe', stderr: 'pipe' });
        f.evidence.note('overlap-external-developer-write', { args, pid: Number(change.stdout.toString().trim()), status: change.exitCode, stderr: change.stderr.toString() });
        assert.equal(change.exitCode, 0, change.stderr.toString());
        assertFiles(f, 'external-overlap-user-bytes-before-team-handoff', f.cwd, { [x]: user, [y]: 'other\n' });
      }
      allowFirst.resolve();
      await arrived(d, firstKey);
      const first = publication(result(d, firstKey), [x], !cross);
      assert.equal(first.attemptId, author.attemptId);
      assertFiles(f, 'overlap-first-real-landing', f.cwd, { [x]: cross ? teamOverlap : merged, [y]: 'other\n', [outside]: outsideBaseline });
      unchangedGit(f, 'overlap-first-landing-keeps-git', before);
      if (cross) {
        await arrived(d, conflictKey);
        const page = yield* snapshot(f, board('overlap-scoped-conflict-provenance', { action: 'conflicts', groupId: peer.groupId }));
        provenConflict = checkConflict(page, first, author, peer);
        const state = yield* snapshot(f, board('overlap-branch-positions-after-conflict'));
        const groups = rows(state.groups);
        assert.equal(groups.find(group => group.groupId === author.groupId)?.syncedRev, first.treeRef);
        const peerPosition = object(groups.find(group => group.groupId === peer.groupId));
        assert.notEqual(string(peerPosition.syncedRev), first.treeRef, 'The conflicted group claimed to have installed the batch');
        assertFiles(f, 'cross-group-conflict-keeps-private-drafts', peer.cwd, { [x]: peerOverlap, [y]: safe, [outside]: outsideBaseline });
        assertFiles(f, 'cross-group-conflict-cannot-overwrite-real', f.cwd, { [x]: teamOverlap, [y]: 'other\n', [outside]: outsideBaseline });
      } else {
        const physical = writeIdentity(f);
        allowRetry.resolve();
        await arrived(d, 'external-overlap-identical-retry');
        await arrived(d, 'external-overlap-different-payload-rejected');
        assert.deepEqual(writeIdentity(f), physical, 'Same-key retries rewrote the real file');
        f.evidence.note('overlap-unchanged-physical-identity-after-retry', { ...physical, batchId: first.batchId });
        await arrived(d, 'external-overlap-peer-confirmed-sync');
        assertFiles(f, 'external-overlap-confirmed-views', author.cwd, { [x]: merged, [y]: 'other\n' });
        assertFiles(f, 'external-overlap-peer-retains-private-bytes', peer.cwd, { [x]: merged, [y]: safe });
      }
      allowPeer.resolve();
      await arrived(d, safeKey);
      const independent = publication(result(d, safeKey), [y], !cross);
      assert.equal(independent.attemptId, peer.attemptId);
      assertFiles(f, 'overlap-independent-peer-landing', f.cwd, { [x]: cross ? teamOverlap : merged, [y]: safe, [outside]: outsideBaseline });
      await confirmIndependentInstall(f, author, independent);
      assertFiles(f, 'overlap-author-receives-independent-peer-landing', author.cwd, {
        [x]: cross ? teamOverlap : merged, [y]: safe, [outside]: cross ? privateAuthor : outsideBaseline,
      });
      if (cross) {
        assertFiles(f, 'cross-group-conflict-still-preserved-after-independent-handoff', peer.cwd, { [x]: peerOverlap, [y]: safe });
      }
      allowFinal.resolve();
      await finished(d, 'RangeAuthor');
      await finished(d, 'RangePeer');
      yield* drain('overlap-coordinator-wait');
      if (!cross) yield* run(project('complete', { revision }));
      yield* run(report('not_committed'));
    },
    async *RangeAuthor() {
      yield* inspectNative(x, 'overlap-author-reads-common-input', baseline);
      await arrived(d, 'overlap-admitted-attempts');
      yield* writers.write(d, 'RangeAuthor');
      if (cross) {
        yield* inspectNative(outside, 'overlap-author-reads-independent-input', outsideBaseline);
        yield* native(marked(edit(outside, outsideBaseline.trim(), privateAuthor.trim()), 'overlap-author-independent-draft'));
      }
      yield* inspectNative(x, 'overlap-author-draft-checked', authors.RangeAuthor.bytes);
      await allowFirst.promise;
      const first = publication(yield* run(submitFirst), [x], !cross);
      if (cross) {
        await allowFinal.promise;
        publication(yield* run(handoff(lastKey, 'submit', { paths: [outside] })), [outside], true);
      } else {
        await allowRetry.promise;
        const replay = publication(yield* run(marked(submitFirst, 'external-overlap-identical-retry')), [x], true);
        for (const key of ['opKey', 'attemptId', 'batchId', 'treeRef', 'previousRev', 'selectedIds'] as const) {
          assert.deepEqual(replay[key], first[key], `Same-key replay changed ${key}`);
        }
        const different = { ...submitFirst, args: { ...submitFirst.args, summary: 'Changed request at the already settled key.' } };
        rejected(yield marked(different, 'external-overlap-different-payload-rejected'), /KEY_REUSED|Operation key has different content/i);
        await allowFinal.promise;
      }
    },
    async *RangePeer() {
      yield* inspectNative(y, 'overlap-peer-reads-independent-input', 'other\n');
      yield* inspectNative(x, 'overlap-peer-reads-common-input', baseline);
      await arrived(d, 'overlap-admitted-attempts');
      yield* writers.write(d, 'RangePeer');
      if (cross) {
        yield* inspectNative(y, 'overlap-peer-rereads-independent-input', 'other\n');
        yield* native(marked(edit(y, 'other', safe.trim()), 'overlap-peer-independent-draft'));
      }
      yield* inspectNative(y, 'overlap-peer-draft-checked', safe);
      await arrived(d, firstKey);
      const first = result(d, firstKey);
      if (cross) {
        const denied = yield* run(handoff(conflictKey, 'ready', { paths: [x] }));
        assert.equal(denied.state, 'aborted');
        assert.equal(denied.disposition, 'blocked');
      } else {
        const peer = members.get('RangePeer')!;
        const deadline = performance.now() + 8_000;
        for (;;) {
          const saved = readSavedBoard(f);
          const group = object(rows(saved.groups).find(row => row.groupId === peer.groupId));
          if (group.head === first.treeRef && group.syncedRev === first.treeRef) break;
          assert(performance.now() < deadline, `Peer never confirmed ${String(first.treeRef)}: ${JSON.stringify(group)}`);
          await Bun.sleep(25);
        }
        yield* inspectNative(x, 'external-overlap-peer-confirmed-sync', merged);
      }
      await allowPeer.promise;
      publication(yield* run(handoff(safeKey, cross ? 'ready' : 'submit', { paths: [y] })), [y], !cross);
      if (cross) {
        await allowFinal.promise;
        const blocked = yield* run(handoff('overlap-peer-reports-unresolved-range', 'blocked'));
        assert.equal(blocked.disposition, 'blocked');
      }
    },
  }, turn => actorInput(f, turn));
  writers.attach(d);
  const abort = new AbortController();
  const fail = d.fail.bind(d);
  d.fail = error => { fail(error); abort.abort(d.failure); };
  try { await liveRpc(f, f.evidence, goal, { deadline: 55_000, signal: abort.signal }); }
  catch (error) { throw d.failure ?? error; }
  finally {
    writers.release();
    allowFirst.resolve();
    allowRetry.resolve();
    allowPeer.resolve();
    allowFinal.resolve();
    d.stop();
  }

  assert(provider);
  const stopped = stoppedBoard(f, 'overlap-after-installed-exit');
  const cleanup = object(stopped.workspace.cleanupProgress);
  assert.equal(cleanup.stage, 'released');
  assert.deepEqual(cleanup.blockers, []);
  assert.equal(stopped.workspace.coordinator, undefined);
  assert.equal(stopped.workspace.provider, undefined);
  assert.equal(processOwnerState(provider.pid, provider.identity), 'stopped');
  assert(!existsSync(provider.mountRoot), 'Installed overlap provider mount survived exit');
  assert.deepEqual(object(stopped.board.goalPlan).constraints, [noCommit]);
  assert.equal(latestGitReport(stopped.board as unknown as Board)?.git.state, 'not_committed');
  for (const member of members.values()) {
    assert(!existsSync(member.cwd), `Mounted view still exists: ${member.cwd}`);
    const preparation = object(rows(stopped.board.preparations).find(row => row.attemptId === member.attemptId));
    assert.equal(preparation.phase, 'settled');
    assert.equal(object(preparation.native).status, 'completed');
    assert.deepEqual(preparation.outstanding, []);
  }
  const landed = cross ? [[firstKey, 'RangeAuthor', x], [safeKey, 'RangePeer', y], [lastKey, 'RangeAuthor', outside]] as const :
    [[firstKey, 'RangeAuthor', x], [safeKey, 'RangePeer', y]] as const;
  const publications = rows(stopped.board.publications);
  assert.deepEqual(publications.map(row => row.batchId), landed.map(([key]) => result(d, key).batchId));
  for (const [key, name, path] of landed) {
    const member = members.get(name)!;
    const live = result(d, key);
    const receipts = stopped.receipts.filter(row => row.kind === 'contribution' && row.opKey === key);
    assert.equal(receipts.length, 1, `Expected exactly one durable receipt for ${key}`);
    assert.deepEqual([receipts[0]?.state, receipts[0]?.attemptId], ['succeeded', member.attemptId]);
    const batch = object(rows(stopped.board.sealedBatches).find(row => row.batchId === live.batchId));
    assert.deepEqual([batch.producerAttemptId, batch.sharedRev, batch.paths], [member.attemptId, live.treeRef, [path]]);
    assert.equal(object(receipts[0]?.result).batchId, live.batchId);
  }
  if (cross) {
    const refused = stopped.receipts.filter(row => row.kind === 'contribution' && row.opKey === conflictKey);
    assert.deepEqual(refused.map(({ attemptId, state }) => [attemptId, state]), [[members.get('RangePeer')?.attemptId, 'aborted']]);
    assert(provenConflict);
    f.evidence.note('overlap-verified-cross-group-provenance', { notice: provenConflict });
  } else {
    using db = new Database(join(f.cwd, '.omp', 'conductor', 'state.db'), { readonly: true, strict: true });
    const saved = stopped.board as unknown as Board;
    const external = externalInputs(db, saved).filter(input => !input.writeback && !input.recovery && input.files.some(file => file.path === x));
    assert.equal(external.length, 1);
    const input = external[0]!;
    const change = input.files.find(file => file.path === x);
    assert.deepEqual([change?.before?.object, change?.after?.object], [sha(baseline), sha(user)]);
    const real = realInputs(db, saved).filter(step => step.files.some(file => file.path === x));
    assert.deepEqual(real.map(step => step.writebackId), [undefined, result(d, firstKey).batchId]);
    assert.equal(real[0]?.revision, input.realRevision);
    const disk = real[1]?.files.find(file => file.path === x);
    assert.deepEqual([disk?.before?.object, disk?.after?.object], [sha(user), sha(merged)]);
    const team = rows(publications[0]?.fragments);
    assert.equal(team.length, 1);
    assert.equal(team[0]?.attemptId, members.get('RangeAuthor')?.attemptId);
    const surviving = object(rows(team[0]?.files).find(file => file.path === x));
    const start = user.lastIndexOf('0');
    assert.deepEqual(rows(surviving.spans).map(span => [span.start, span.end]), [[start, start + 1]]);
    assert.deepEqual([object(surviving.before).object, object(surviving.after).object], [sha(user), sha(merged)]);
    f.evidence.note('overlap-verified-user-and-team-lineage', { external: input, real, team });
  }
  assertFiles(f, 'overlap-worktree-after-release', f.cwd, { [x]: cross ? teamOverlap : merged, [y]: safe,
    [outside]: cross ? privateAuthor : outsideBaseline, 'user.txt': 'user-unstaged\n', 'untracked.txt': 'user-untracked\n' });
  unchangedGit(f, 'overlap-user-no-commit-preserves-index-and-refs', before);
  const unstagedPaths = f.git('-c', 'diff.autoRefreshIndex=false', 'diff', '--no-ext-diff', '--name-only', '-z', '--')
    .split('\0').filter(Boolean).sort();
  f.evidence.note('overlap-final-unstaged-paths', { paths: unstagedPaths });
  assert.deepEqual(unstagedPaths, [x, y, 'user.txt', ...(cross ? [outside] : [])].sort());
}

export const overlapCases = [
  { id: 'cross-group-overlap', covers: [], run: (f: InstalledFixture) => overlap(f, 'cross-group'), observations: [
    { case: 'T-A38', observation: 'Both mounted writers overlapped; the conflict identifies the two verified authors, actual range, and input versions.' },
    { case: 'T-A89', observation: 'The refused path and both private drafts survive; independent handoffs still land.' },
  ] },
  { id: 'external-overlap', covers: [], run: (f: InstalledFixture) => overlap(f, 'external'), observations: [
    { case: 'T-A55', observation: 'The real developer edit wins only the overlapping interval; both disjoint same-line edits survive.' },
    { case: 'T-A91', observation: 'The explicit no-commit instruction survives recorded intent, verified handoff, completion, and exit.' },
  ] },
];
