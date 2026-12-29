import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, lstatSync, openSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import type { Board } from '../src/planning/model.ts';
import { readContent } from '../src/storage/content-objects.ts';
import { externalInputs, realInputs } from '../src/storage/input-history.ts';
import { processIdentity, processOwnerState } from '../src/storage/process-identity.ts';
import { readSavedBoard, stoppedBoard, type InstalledFixture } from './autonomous-team-evidence.ts';
import { liveRpc } from './autonomous-team-rpc.ts';
import { actorInput, fixturePrompt, initializeGoal, inspectNative, installNativeFaultPreload, lead, makeGroup, nativeBatch } from './autonomous-team-scripted.ts';
import { edit, json, original, outside, write, x, y, type Driver, type Json } from './p0-driver.ts';
import { arrived, assertFiles, board, execution, finished, handoff, marked, native, object, publication, reportOnly, result, rows,
  run, scripted, snapshot, string, unchangedGit, wait, workspaceProvider } from './p1-live-driver.ts';
import { observerChange } from './team-faults-observer.ts';

const noCommit = 'Do not create a Git commit.';
const userFiles = { [outside]: 'outside-unchanged\n', 'user.txt': 'user-unstaged\n', 'untracked.txt': 'user-untracked\n' };

type Expert = { name: string; executionId: string; groupId: string; attemptId: string; cwd: string; native: Json };
type Provider = { pid: number; identity: string; instance: string; mountRoot: string; epoch: number };

function prepareUserGit(f: InstalledFixture, label: string) {
  writeFileSync(join(f.cwd, 'user.txt'), 'user-staged\n');
  f.git('add', '--', 'user.txt');
  writeFileSync(join(f.cwd, 'user.txt'), userFiles['user.txt']);
  writeFileSync(join(f.cwd, 'untracked.txt'), userFiles['untracked.txt']);
  return f.gitState(label);
}

function verifyOriginalGit(f: InstalledFixture, label: string, before: Json, changedPath: string) {
  const { index } = unchangedGit(f, label, before);
  assert(Array.isArray(index) && index.length > 0, 'Missing tracked fixture files');
  // Preserve Git-visible mode changes, but also hash every tracked file: the deliberate
  // same-size restored-mtime edit can be invisible to Git's index stat cache.
  const gitVisible = f.git('-c', 'diff.autoRefreshIndex=false', 'diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', '--')
    .split('\0').filter(Boolean);
  const unstaged = new Set(gitVisible);
  for (const entry of index) {
    const [, oid, path] = /^100(?:644|755) ([a-f0-9]{40}|[a-f0-9]{64}) 0\t(.+)$/.exec(string(entry)) ?? [];
    assert(oid && path, `Expected a normal stage-zero fixture file: ${entry}`);
    const disk = join(f.cwd, path);
    if (!lstatSync(disk, { throwIfNoEntry: false })?.isFile()) {
      unstaged.add(path);
      continue;
    }
    const bytes = readFileSync(disk);
    const objectId = createHash(oid.length === 40 ? 'sha1' : 'sha256').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    if (objectId !== oid) unstaged.add(path);
  }
  const unstagedPaths = [...unstaged].sort();
  f.evidence.note('fault-unstaged-paths', { label, gitVisible, unstagedPaths });
  assert.deepEqual(unstagedPaths, ['user.txt', changedPath].sort(), `${label}: unexpected unstaged changes`);
}

function expert(state: Json, name: string): Expert {
  const row = execution(state, name);
  const attempt = object(row.active);
  const nativeJob = object(attempt.nativeJob);
  string(nativeJob.id);
  assert(Number.isSafeInteger(nativeJob.generation));
  return { name, executionId: string(row.executionId), groupId: string(row.groupId),
    attemptId: string(attempt.attemptId), cwd: string(attempt.cwd), native: nativeJob };
}

function providerIdentity(f: InstalledFixture, label: string): Provider {
  const provider = workspaceProvider(f, label);
  return { ...provider, identity: processIdentity(provider.pid) };
}

async function observed<T>(d: Driver, label: string, sample: () => T | undefined) {
  const deadline = performance.now() + 12_000;
  do {
    if (d.failure) throw d.failure;
    const value = sample();
    if (value !== undefined) return value;
    await Bun.sleep(35);
  } while (performance.now() < deadline);
  return assert.fail(`Required installed observation not reached: ${label}`);
}

async function joinedView(f: InstalledFixture, d: Driver, member: Expert, accept: (head: string) => boolean) {
  return observed(d, `${member.name} confirmed shared input`, () => {
    const state = readSavedBoard(f);
    const head = string(object(state.workspace).head);
    const group = rows(state.groups).find(row => row.groupId === member.groupId);
    if (group?.syncedRev === head && group.head === head && accept(head)) return head;
  });
}

async function runTeam(f: InstalledFixture, d: Driver, goal: string) {
  const abort = new AbortController();
  const fail = d.fail.bind(d);
  d.fail = error => { fail(error); abort.abort(d.failure); };
  try {
    await liveRpc(f, f.evidence, goal, { deadline: 55_000, signal: abort.signal });
  } catch (error) {
    throw d.failure ?? error;
  } finally { d.stop(); }
  if (d.failure) throw d.failure;
}

function* drain(label: string) {
  for (let i = 0; i < 5; i++) {
    const reply = yield* native(wait(`${label}-${i}`));
    if (!/## Still Running|Wait interrupted by message\./.test(reply)) return;
  }
  assert.fail(`${label}: native jobs did not reach a terminal state`);
}

function cleanup(f: InstalledFixture, label: string, provider: Provider | undefined,
  members: readonly Expert[], cancelled?: Expert) {
  assert(provider, 'No real installed provider was observed');
  const stopped = stoppedBoard(f, label);
  const progress = object(stopped.workspace.cleanupProgress);
  assert.equal(progress.stage, 'released');
  assert.deepEqual(progress.blockers, []);
  assert.equal(stopped.workspace.coordinator, undefined);
  assert.equal(stopped.workspace.provider, undefined);
  assert.equal(stopped.workspace.runEpoch, provider.epoch);
  assert.equal(processOwnerState(provider.pid, provider.identity), 'stopped');
  assert.equal(existsSync(provider.mountRoot), false, 'The native aggregate mount was not removed');
  assert.equal(rows(stopped.board.preparations).length, members.length);
  assert.equal(stopped.executions.length, members.length);
  for (const member of members) {
    const saved = object(stopped.executions.find(row => row.id === member.executionId));
    assert.equal(saved.name, member.name);
    assert.deepEqual(rows(saved.attempts).map(row => [row.attemptId, row.nativeJob]), [[member.attemptId, member.native]]);
    const preparation = object(rows(stopped.board.preparations).find(row => row.attemptId === member.attemptId));
    assert.equal(preparation.phase, 'settled');
    assert.deepEqual(preparation.outstanding, []);
    const job = object(preparation.native);
    assert.equal(job.id, member.native.id);
    assert.equal(job.generation, member.native.generation);
    assert.equal(job.status, member === cancelled ? 'cancelled' : 'completed');
    assert(Number.isFinite(job.endTime));
    assert.equal(existsSync(member.cwd), false, `The view for ${member.name} is still accessible`);
  }
  assert(rows(stopped.board.executions).every(row => row.active === undefined));
  f.evidence.note('fault-cleanup-verified', { label, provider, cleanup: progress, preparations: stopped.board.preparations });
  return stopped;
}

function physicalWriteIdentity(f: InstalledFixture, path: string) {
  const info = statSync(join(f.cwd, path), { bigint: true });
  return [info.ino, info.mtimeNs];
}

function verifyHandoff(stopped: { board: Json; receipts: Json[] }, owner: Expert, receipt: Json, key: string, paths: string[]) {
  const receipts = stopped.receipts.filter(row => row.kind === 'contribution' || row.kind === 'handoff');
  assert.equal(receipts.length, 1, 'Expected just one successful handoff, even after retry');
  const durable = receipts[0]!;
  assert.equal(durable.attemptId, owner.attemptId);
  assert.equal(durable.opKey, key);
  assert.equal(durable.state, 'succeeded');
  assert.equal(object(durable.result).batchId, receipt.batchId);
  assert.deepEqual(rows(stopped.board.sealedBatches).map(row => [row.batchId, row.producerAttemptId, row.receiptKey, row.paths]),
    [[receipt.batchId, owner.attemptId, key, paths]]);
}

async function observerPipeGap(f: InstalledFixture) {
  const goal = fixturePrompt(`Read the mounted fixture, preserve changes made independently in the original worktree, and report its verified state. ${noCommit}`);
  const before = prepareUserGit(f, 'observer-gap-original-git');
  const arm = join(f.dir, 'observer-gap.arm');
  const trace = join(f.evidence.dir, 'observer-pipe.jsonl');
  const readTrace = () => existsSync(trace) ? readFileSync(trace, 'utf8').split('\n').slice(0, -1).map(json) : [];
  const recovered = Promise.withResolvers<void>();
  let watcher: Expert | undefined, provider: Provider | undefined, recoveredHead: string | undefined;
  const key = 'report-after-observer-gap';
  const d: Driver = scripted(f, {
    async *Main() { yield* native(lead()); await finished(d, 'Coordinator'); yield* drain('observer-gap-main'); },
    async *Coordinator() {
      yield* initializeGoal(f, goal, [noCommit]);
      yield* native(nativeBatch('observer-gap-dispatch', [['Watcher', 'Read and report the bytes before and after the real observer pipe is lost.']]));
      await arrived(d, 'observer-initial-native-read');
      const state = yield* snapshot(f, board('observer-gap-before-interruption'));
      watcher = expert(state, 'Watcher');
      provider = providerIdentity(f, 'observer-gap-active-provider');
      const initial = string(object(state.workspace).head);
      assertFiles(f, 'observer-gap-before-worktree-edit', f.cwd, { [x]: original, [y]: observerChange.before, ...userFiles });
      const active = readTrace().findLast(row => row.event === 'observer-request');
      assert(active, 'Native dispatch did not arm a real intercepted discovery child');
      assert(!readTrace().some(row => row.instance === active.instance && row.event === 'observer-child-closed'));
      writeFileSync(arm, string(active.instance));
      const replacement = await observed(d, 'intercepted pipe EOF, offline edit, and new discovery child', () => {
        const rows = readTrace();
        const edit = rows.findIndex(row => row.event === 'observer-offline-edit' && row.instance === active.instance);
        if (edit < 0) return;
        assert.deepEqual(rows.slice(edit - 2, edit + 1).map(row => [row.event, row.instance, row.pid]),
          ['observer-pipe-end', 'observer-child-closed', 'observer-offline-edit'].map(event => [event, active.instance, active.pid]));
        assert.equal(rows[edit - 1]?.interrupted, true);
        const next = rows.slice(edit + 1).find(row => row.event === 'observer-request' && row.instance !== active.instance);
        if (next) return next;
      });
      recoveredHead = await joinedView(f, d, watcher, head => head !== initial);
      assertFiles(f, 'observer-gap-caught-up-mounted-view', watcher.cwd, { [x]: original, [y]: observerChange.after });
      f.evidence.note('observer-gap-confirmed', { interrupted: active, replacement, initial, recoveredHead, watcher });
      recovered.resolve();
      await finished(d, 'Watcher');
      yield* drain('observer-gap-coordinator');
    },
    async *Watcher() {
      yield* inspectNative(y, 'observer-initial-native-read', observerChange.before);
      await recovered.promise;
      yield* inspectNative(y, 'observer-recovered-native-read', observerChange.after);
      const submit = handoff(key, 'submit');
      const receipt = reportOnly(yield* run(submit));
      const replay = reportOnly(yield* run(marked(submit, 'replay-observer-gap-handoff')));
      assert.equal(replay.batchId, receipt.batchId);
    },
  }, turn => actorInput(f, turn));
  const restore = installNativeFaultPreload(f, join(import.meta.dir, 'autonomous-prepare-fault.ts'));
  const env = {
    CONDUCTOR_ACCEPTANCE_PREPARE_PROVIDER: join(f.packageRoot, 'native', 'workspace', 'dist',
      `${process.platform}-${process.arch}`, process.platform === 'win32' ? 'omp-workspace.exe' : 'omp-workspace'),
    CONDUCTOR_ACCEPTANCE_DISCOVERY_ROOT: f.cwd, CONDUCTOR_ACCEPTANCE_DISCOVERY_ARM: arm, CONDUCTOR_ACCEPTANCE_DISCOVERY_TRACE: trace,
  };
  Object.assign(f.env, env);
  try { await runTeam(f, d, goal); }
  finally {
    recovered.resolve();
    restore();
    for (const name of Object.keys(env)) delete f.env[name];
  }
  assert(watcher && recoveredHead);
  const stopped = cleanup(f, 'observer-gap-cleanup', provider, [watcher]);
  const observerTrace = readTrace();
  const [offlineEdit] = observerTrace.filter(row => row.event === 'observer-offline-edit');
  assert.equal(observerTrace.filter(row => row.event === 'observer-offline-edit').length, 1);
  assert.equal(offlineEdit?.path, y);
  for (const request of observerTrace.filter(row => row.event === 'observer-request')) {
    assert(observerTrace.some(row => row.event === 'observer-child-closed' && row.instance === request.instance && row.pid === request.pid),
      'An intercepted discovery child never reported closure');
  }
  verifyHandoff(stopped, watcher, result(d, key), key, []);
  assert.deepEqual(stopped.board.publications ?? [], [], 'Observer recovery is not a team writeback');
  using db = new Database(join(f.cwd, '.omp', 'conductor', 'state.db'), { readonly: true, strict: true });
  const persisted = stopped.board as unknown as Board;
  const realSteps = realInputs(db, persisted).filter(step => step.files.some(file => file.path === y));
  assert.equal(realSteps.length, 1);
  const real = realSteps[0]!;
  assert.equal(real.writebackId, undefined);
  const sharedSteps = externalInputs(db, persisted).filter(step => step.realRevision === real.revision);
  assert.equal(sharedSteps.length, 1);
  const shared = sharedSteps[0]!;
  assert.equal(shared.revision, recoveredHead);
  assert.equal(shared.writeback, undefined);
  assert.equal(shared.recovery, undefined);
  assert.deepEqual(real.files.map(file => file.path), [y]);
  assert.deepEqual(shared.files, real.files);
  const { before: oldFile, after: newFile } = real.files[0]!;
  assert(oldFile?.object && newFile?.object);
  assert.equal(readContent(f.cwd, oldFile.object, oldFile.size).toString('utf8'), observerChange.before);
  assert.equal(readContent(f.cwd, newFile.object, newFile.size).toString('utf8'), observerChange.after);
  f.evidence.note('observer-gap-durable-input', { real, shared });
  assertFiles(f, 'observer-gap-preserved-real-worktree', f.cwd, { [x]: original, [y]: observerChange.after, ...userFiles });
  verifyOriginalGit(f, 'observer-gap-did-not-alter-index-or-head', before, y);
}

async function pinnedSqliteReader(f: InstalledFixture) {
  const goal = fixturePrompt(`Publish the checked request change while an independent reader holds a real object catalog snapshot. ${noCommit}`);
  const before = prepareUserGit(f, 'sqlite-checkpoint-original-git');
  const next = 'request=pinned-sqlite\nresponse=old\n';
  const digest = createHash('sha256').update(next).digest('hex');
  const catalog = join(f.cwd, '.omp', 'conductor', 'objects.db');
  const key = 'sqlite-writer-submit';
  const readerPinned = Promise.withResolvers<void>();
  const readerDrained = Promise.withResolvers<void>();
  let reader: Database | undefined, writer: Expert | undefined, provider: Provider | undefined;
  const d: Driver = scripted(f, {
    async *Main() { yield* native(lead()); await finished(d, 'Coordinator'); yield* drain('sqlite-main'); },
    async *Coordinator() {
      yield* initializeGoal(f, goal, [noCommit]);
      yield* native(nativeBatch('sqlite-dispatch', [['Writer', 'Verify, edit and submit the request using the mounted view.']]));
      await arrived(d, 'sqlite-writer-initial-read');
      const state = yield* snapshot(f, board('sqlite-before-reader-pin'));
      writer = expert(state, 'Writer');
      provider = providerIdentity(f, 'sqlite-active-provider');
      assertFiles(f, 'sqlite-before-mounted-write', f.cwd, { [x]: original, [y]: 'other\n', ...userFiles });
      using probe = new Database(catalog, { readwrite: true, strict: true });
      probe.exec('PRAGMA busy_timeout=0');
      assert.deepEqual(probe.query('PRAGMA journal_mode').values(), [['wal']]);
      const checkpoint = probe.query<{ busy: number; log: number; checkpointed: number }, []>('PRAGMA wal_checkpoint(TRUNCATE)');
      const clean = await observed(d, 'catalog checkpoint baseline', () => {
        const state = checkpoint.get();
        if (state?.busy === 0) return state;
      });
      assert.deepEqual(clean, { busy: 0, log: 0, checkpointed: 0 });
      reader = new Database(catalog, { readonly: true, strict: true });
      reader.exec('BEGIN');
      const count = reader.query('SELECT count(*) FROM content_objects').values();
      const lookup = 'SELECT size FROM content_objects WHERE digest = ?';
      const oldSnapshot = reader.query(lookup);
      assert.equal(oldSnapshot.get(digest), null, 'Novel mounted bytes were already present before this fault');
      f.evidence.note('sqlite-catalog-reader-pinned', { clean, count, writer });
      readerPinned.resolve();
      await arrived(d, key);
      const receipt = publication(result(d, key), [x], true);
      const written = physicalWriteIdentity(f, x);
      assert.equal(oldSnapshot.get(digest), null, 'The independent read transaction moved to the writer’s newer snapshot');
      assert.deepEqual(probe.query(lookup).get(digest), { size: Buffer.byteLength(next) });
      const blocked = checkpoint.get();
      const walBytes = statSync(`${catalog}-wal`).size;
      assert(blocked && blocked.busy === 1 && blocked.log > blocked.checkpointed && walBytes > 0,
        `${JSON.stringify(blocked)}: the real WAL checkpoint did not block behind the reader`);
      assertFiles(f, 'sqlite-writer-landed-while-reader-was-pinned', f.cwd, { [x]: next, [y]: 'other\n', ...userFiles });
      f.evidence.note('sqlite-checkpoint-blocked-with-successful-publication', { blocked, walBytes, receipt });
      reader.exec('COMMIT');
      reader.close();
      reader = undefined;
      const released = await observed(d, 'checkpoint completion after the pinned reader released', () => {
        const state = checkpoint.get();
        if (state?.busy === 0) return state;
      });
      const releasedWalBytes = statSync(`${catalog}-wal`, { throwIfNoEntry: false })?.size ?? 0;
      assert.deepEqual(released, clean);
      assert.equal(releasedWalBytes, 0, 'Checkpoint reported completion without retiring the WAL');
      f.evidence.note('sqlite-checkpoint-released', { released, releasedWalBytes });
      readerDrained.resolve();
      await finished(d, 'Writer');
      yield* drain('sqlite-coordinator');
      assert.deepEqual(physicalWriteIdentity(f, x), written, 'Retry rewrote the original worktree file');
    },
    async *Writer() {
      yield* inspectNative(x, 'sqlite-writer-initial-read', original);
      await readerPinned.promise;
      yield* native(marked(edit(x, 'request=old', 'request=pinned-sqlite'), 'sqlite-mounted-write'));
      yield* inspectNative(x, 'sqlite-writer-reads-draft', next);
      const submit = handoff(key, 'submit', { paths: [x] });
      const landed = publication(yield* run(submit), [x], true);
      await readerDrained.promise;
      const replay = publication(yield* run(marked(submit, 'replay-sqlite-writer-handoff')), [x], true);
      assert.equal(replay.batchId, landed.batchId);
      assert.equal(replay.publishedRev, landed.publishedRev);
    },
  }, turn => actorInput(f, turn));
  try { await runTeam(f, d, goal); }
  finally { reader?.close(); readerPinned.resolve(); readerDrained.resolve(); }
  assert(writer);
  const stopped = cleanup(f, 'sqlite-catalog-cleanup', provider, [writer]);
  const receipt = result(d, key);
  verifyHandoff(stopped, writer, receipt, key, [x]);
  assert.deepEqual(rows(stopped.board.publications).map(row => row.batchId), [receipt.batchId]);
  assertFiles(f, 'sqlite-checkpoint-preserved-original-worktree', f.cwd, { [x]: next, [y]: 'other\n', ...userFiles });
  verifyOriginalGit(f, 'sqlite-checkpoint-kept-index-and-head', before, x);
}

async function lateWritableHandle(f: InstalledFixture) {
  const goal = fixturePrompt(`Leave the cancelled expert's private draft intact, publish only the other group’s verified file, and drain the final writable handle. ${noCommit}`);
  const before = prepareUserGit(f, 'late-writer-original-git');
  const draft = 'request=cancelled-private\nresponse=old\n';
  const landedBytes = 'other-group-progress\n';
  const key = 'free-group-submit';
  const holdBusy = Promise.withResolvers<void>();
  const letFreePublish = Promise.withResolvers<void>();
  const verifyCatchup = Promise.withResolvers<void>();
  let fd: number | undefined, busy: Expert | undefined, peer: Expert | undefined, free: Expert | undefined;
  let provider: Provider | undefined;
  const d: Driver = scripted(f, {
    async *Main() { yield* native(lead()); await finished(d, 'Coordinator'); yield* drain('late-writer-main'); },
    async *Coordinator() {
      yield* initializeGoal(f, goal, [noCommit]);
      yield* run(makeGroup('BusyGroup', ['BusyWriter', 'BusyReader']));
      yield* run(makeGroup('FreeGroup', ['FreeWriter']));
      yield* native(nativeBatch('late-writer-dispatch', [
        ['BusyWriter', 'Make only a private edit; it must not appear in the physical worktree.'],
        ['BusyReader', 'Observe the private edit and verify this view catches up after a writable handle closes.'],
        ['FreeWriter', 'Publish a disjoint verified change without waiting for the other mounted group.'],
      ]));
      await arrived(d, 'late-writer-private-read');
      await arrived(d, 'busy-reader-initial-native-read');
      await arrived(d, 'free-writer-initial-native-read');
      const state = yield* snapshot(f, board('late-writer-members-admitted'));
      busy = expert(state, 'BusyWriter');
      peer = expert(state, 'BusyReader');
      free = expert(state, 'FreeWriter');
      assert.equal(busy.groupId, peer.groupId);
      assert.equal(busy.cwd, peer.cwd);
      assert.notEqual(busy.groupId, free.groupId);
      assert.notEqual(busy.cwd, free.cwd);
      provider = providerIdentity(f, 'late-writer-active-provider');
      const originalHead = string(object(state.workspace).head);
      assertFiles(f, 'busy-writer-private-before-cancel', busy.cwd, { [x]: draft, [y]: 'other\n' });
      assertFiles(f, 'free-writer-cannot-see-private-draft', free.cwd, { [x]: original, [y]: 'other\n' });
      assertFiles(f, 'late-writer-before-cancel-physical-worktree', f.cwd, { [x]: original, [y]: 'other\n', ...userFiles });
      fd = openSync(join(busy.cwd, x), 'r+');
      const job = string(busy.native.id);
      const cancel = write(`proc://${job}/kill`, '');
      const cancellation = yield* native(marked(cancel, 'late-writer-cancel-original-job'));
      assert.match(cancellation, /Cancelled background job|Cancellation requested for background job/);
      holdBusy.resolve();
      const held = await observed(d, 'terminal native job still holding a genuine writable handle', () => {
        const preparation = rows(readSavedBoard(f).preparations).find(row => row.attemptId === busy?.attemptId);
        const nativeJob = object(preparation?.native);
        if (nativeJob.status === 'cancelled' && Number.isFinite(nativeJob.endTime) && preparation?.phase === 'cleaning' &&
          Array.isArray(preparation.outstanding) && preparation.outstanding.includes('writable-handles')) return preparation;
      });
      assert.equal(object(held.native).generation, busy.native.generation);
      f.evidence.note('late-writer-native-terminal-handle-retained', { held, busy, peer, free });
      const retry = yield marked(cancel, 'late-writer-stale-cancel');
      assert.match(retry.text, /already cancelled|no exact current native job|not found/i);
      const stillActive = yield* snapshot(f, board('late-writer-unrelated-generations-still-admitted'));
      for (const member of [peer, free]) assert.deepEqual(expert(stillActive, member.name), member);
      letFreePublish.resolve();
      await arrived(d, key);
      const receipt = publication(result(d, key), [y], true);
      const written = physicalWriteIdentity(f, y);
      const target = string(receipt.publishedRev);
      await joinedView(f, d, free, head => head === target);
      const lag = yield* snapshot(f, board('late-writer-busy-group-behind-free-group'));
      const group = object(rows(lag.groups).find(row => row.groupId === busy?.groupId));
      assert.equal(group.syncedRev, originalHead);
      assert.notEqual(group.head, target);
      const busyId = busy.groupId;
      const changes = yield* snapshot(f, board('late-writer-group-pending-events', { action: 'changes', groupId: busyId, cursor: 0 }));
      const pending = rows(changes.items).find(row => row.kind === 'pending' && row.summary === 'BUSY' && row.targetRev === target);
      assert(pending, 'The installed group did not record a BUSY sync reason for the published target');
      const cleaning = object(rows(readSavedBoard(f).preparations).find(row => row.attemptId === busy?.attemptId));
      assert.equal(cleaning.phase, 'cleaning');
      assert(Array.isArray(cleaning.outstanding) && cleaning.outstanding.includes('writable-handles'));
      assertFiles(f, 'late-writer-actual-bytes-while-group-is-busy', busy.cwd, { [x]: draft, [y]: 'other\n' });
      assertFiles(f, 'late-writer-other-group-already-published', free.cwd, { [x]: original, [y]: landedBytes });
      assertFiles(f, 'late-writer-published-only-free-group-input', f.cwd, { [x]: original, [y]: landedBytes, ...userFiles });
      f.evidence.note('late-writer-proved-independent-progress', { pending, cleaning, busyId, target, receipt });
      assert(fd !== undefined);
      closeSync(fd);
      fd = undefined;
      f.evidence.note('late-writer-last-handle-released', { busyId, target });
      await joinedView(f, d, peer, head => head === target);
      assertFiles(f, 'late-writer-resumed-without-losing-private-draft', busy.cwd, { [x]: draft, [y]: landedBytes });
      verifyCatchup.resolve();
      await finished(d, 'BusyReader');
      await finished(d, 'FreeWriter');
      yield* drain('late-writer-coordinator');
      assert.deepEqual(physicalWriteIdentity(f, y), written, 'Late handle release or retry rewrote the published file');
    },
    async *BusyWriter() {
      yield* inspectNative(x, 'late-writer-initial-native-read', original);
      yield* native(marked(edit(x, 'request=old', 'request=cancelled-private'), 'late-writer-private-edit'));
      yield* inspectNative(x, 'late-writer-private-read', draft);
      await holdBusy.promise;
    },
    async *BusyReader() {
      await arrived(d, 'late-writer-private-read');
      yield* inspectNative(y, 'busy-reader-initial-native-read', 'other\n');
      await verifyCatchup.promise;
      yield* inspectNative(y, 'busy-reader-caught-up-native-read', landedBytes);
      yield* inspectNative(x, 'busy-reader-original-draft-native-read', draft);
    },
    async *FreeWriter() {
      yield* inspectNative(y, 'free-writer-initial-native-read', 'other\n');
      await letFreePublish.promise;
      yield* native(marked(edit(y, 'other', 'other-group-progress'), 'free-writer-edit'));
      yield* inspectNative(y, 'free-writer-rereads-private-bytes-before-submit', landedBytes);
      const submit = handoff(key, 'submit', { paths: [y] });
      const published = publication(yield* run(submit), [y], true);
      await verifyCatchup.promise;
      const replay = publication(yield* run(marked(submit, 'replay-free-group-handoff')), [y], true);
      assert.equal(replay.batchId, published.batchId);
      assert.equal(replay.publishedRev, published.publishedRev);
    },
  }, turn => actorInput(f, turn));
  try { await runTeam(f, d, goal); }
  finally {
    if (fd !== undefined) closeSync(fd);
    holdBusy.resolve(); letFreePublish.resolve(); verifyCatchup.resolve();
  }
  assert(busy && peer && free);
  const stopped = cleanup(f, 'late-writer-cleanup', provider, [busy, peer, free], busy);
  const receipt = result(d, key);
  verifyHandoff(stopped, free, receipt, key, [y]);
  assert.deepEqual(rows(stopped.board.publications).map(row => row.batchId), [receipt.batchId]);
  assertFiles(f, 'late-writer-final-physical-worktree', f.cwd, { [x]: original, [y]: landedBytes, ...userFiles });
  verifyOriginalGit(f, 'late-writer-kept-real-index-and-head', before, y);
}

export const teamFaultCases = [
  { id: 'team-observer-pipe-gap', run: observerPipeGap,
    observation: 'Real installed discovery pipe EOF, edit before replacement, one external input, catch-up and cleanup.' },
  { id: 'team-pinned-sqlite-reader', run: pinnedSqliteReader,
    observation: 'Read transaction pins the real object catalog WAL while a mounted expert publishes; checkpoint succeeds after release.' },
  { id: 'team-late-writable-handle', run: lateWritableHandle,
    observation: 'Cancelled native job retains a real writable handle while a second group progresses; exact resume and cleanup after release.' },
].map(({ id, run, observation }) => ({ id, run, source: 'fixed-input' as const, covers: [],
  observations: [{ case: 'workspace-performance §19', observation }] }));
