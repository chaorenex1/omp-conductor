// OMP_CONDUCTOR_LIVE=1 bun tests/branch-propagation-benchmark.ts [both|local|isolated] [1,10,100] [8,16,32] [workloads]
// OMP_CONDUCTOR_LIVE=1 bun tests/branch-propagation-benchmark.ts --smoke [local|isolated]
import { strict as assert } from 'node:assert';
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { open, writeFile, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { collaborationBoard } from '../src/collaboration/collaboration.ts';
import { beginOperation, endOperation } from '../src/collaboration/contributions.ts';
import { syncConsumers, syncStatus } from '../src/collaboration/sync.ts';
import { WorkspaceOwner } from '../src/host/dispatch.ts';
import { sampleHandoffRealInputs } from '../src/host/real-watch.ts';
import { bindAttempt, closeAttempt, createPlanGroup, startAttempt, type SharedAssignment } from '../src/planning/plan.ts';
import { mainlineSteps, reconcileRealInputs, settleRealInputs, type RealInputSettlement } from '../src/publication/external-input.ts';
import { publishContribution } from '../src/publication/publication.ts';
import { publicationPlan } from '../src/publication/publication-state.ts';
import { realInputs } from '../src/storage/input-history.ts';
import { readVersionRefs } from '../src/storage/version-refs.ts';
import { openWorkspaceStore, type WorkspaceIntent, type WorkspaceReceipt } from '../src/storage/workspace-store.ts';
import { recoverGroup } from '../src/workspace/checkpoints.ts';
import { assertWorkspaceAvailable, type Workspace } from '../src/workspace/workspace.ts';
import { countDelta, durableCounts, mountedReaders, observeNative, type DurableCounts, type DurableDelta } from './branch-propagation-observations.ts';
import { beginExecution } from './execution-fixture.ts';
import { waitForReleasedWriters } from './p2-recovery-fixture.ts';
import { assertProjection, contentChanges, enumerate, pathIndexRepository } from './path-index-fixture.ts';
import { modes, type Mode } from './scan-background-fixture.ts';

const workloads = ['empty-branch', 'different-files', 'same-line', 'contention', 'directory-replace', 'dependency-reinstall', 'user-during-landing'] as const;
const topologies = ['concentrated', 'distributed', 'busy-subset'] as const;
type Workload = (typeof workloads)[number];
type Topology = (typeof topologies)[number];
type Sample = { mode: Mode; groups: number; active: number; workload: Workload; topology: Topology };
type SharedCost = DurableDelta & { acceptedCoverage: number; oneSharedScanStats: RealInputSettlement['scanStats'] };
const emit = (record: unknown) => console.log(JSON.stringify(record));
const probe = 'reader.txt', probeText = 'Independent mounted-read probe\n';
const line = 'line.txt', startLine = 'first=0; second=0; third=0\n';
const shared = 'shared.txt', draft = 'draft.txt', user = 'user.txt', heldPath = 'held.txt';
const tree = 'tree', dependency = 'node_modules/matrix-package';
const present = (cwd: string, path: string) => existsSync(join(cwd, path));
const text = (cwd: string, path: string) => readFileSync(join(cwd, path), 'utf8');
const alphabet = (index: number) => String.fromCharCode(65 + Math.floor(index / 26), 65 + index % 26);

function configuration(sample: Sample) {
  const ids = Array.from({ length: sample.groups }, (_, i) => `Branch${alphabet(i)}View`);
  const members = Array.from({ length: sample.active }, (_, i) => ({ name: `Expert${alphabet(i)}Reader`,
    group: ids[sample.topology === 'concentrated' ? 0 : i % ids.length]! }));
  const populated = [...new Set(members.map(member => member.group))];
  const busy = sample.topology === 'busy-subset' ? populated.slice(-Math.max(1, Math.floor(populated.length / 4))) : [];
  return { ids, members, populated, busy };
}

async function run(sample: Sample) {
  await assertWorkspaceAvailable();
  using repo = pathIndexRepository({ [line]: startLine, [probe]: probeText, [shared]: 'shared before\n',
    [draft]: 'draft before\n', [user]: 'user before\n', [heldPath]: 'writer handle probe\n', [`${tree}/old.txt`]: 'old subtree\n' });
  const { root } = repo;
  repo.write(`${dependency}/index.js`, 'exports.value = 1;\n');
  repo.write(`${dependency}/old.js`, 'exports.retired = 1;\n');
  const store = openWorkspaceStore(root, sample.mode);
  const { ids, members, populated, busy } = configuration(sample);
  const coordinator = 'MatrixCoordinator';
  const mounted = new Map<string, { cwd: string; rootIdentity: string }>();
  const writers = new Map<string, FileHandle>();
  let provider: Workspace | undefined;
  try {
    store.start('Measure production mounted branch propagation');
    const lease = store.claimCoordinator('branch-propagation');
    store.setBaseline(prepareBaseline(root), lease);
    await reconcileRealInputs(store, { lease });
    const initialHead = store.view().workspace!.head!;
    const seed = durableCounts(root);
    for (const id of ids) store.mutate(board => {
      createPlanGroup(board, id, { memberNames: members.filter(member => member.group === id).map(member => member.name) }).state = 'active';
    }, lease);
    assert.deepEqual(countDelta(seed, durableCounts(root)), { newCatalogObjects: 0, newImmutablePages: 0 });
    assert(store.view().groups!.every(group => group.head === initialHead && group.syncedRev === initialHead));
    const workspace = provider = await new WorkspaceOwner(store, root, lease, coordinator, 'Main').ensureProvider();
    for (const id of ids) mounted.set(id, await recoverGroup(store, workspace, id));
    const afterMount = durableCounts(root);
    assert.deepEqual(countDelta(seed, afterMount), { newCatalogObjects: 0, newImmutablePages: 0 });
    assert.equal(new Set([...mounted.values()].map(view => view.rootIdentity)).size, sample.groups);
    const actors = members.map(({ name, group }, index) => {
      const attempt = store.mutate(board => {
        const reserved = beginExecution(board, { name, parentSid: lease.session, parentMember: coordinator });
        const view = mounted.get(group)!;
        return bindAttempt(board, startAttempt(board, reserved, view.cwd, view.rootIdentity), `expert-${index}`);
      }, lease);
      assert.equal(attempt.group, group);
      return attempt;
    });
    assert.equal(new Set(actors.map(actor => actor.attemptId)).size, sample.active);
    emit({ type: 'fixture', sample, platform: process.platform, provider: (await workspace.status()).backend,
      initialHead, populatedGroups: populated, busyGroups: busy, seedAndOpen: countDelta(seed, afterMount),
      participants: actors.map(({ group, attemptId, sid }) => ({ group, attemptId, sid })),
      scope: 'Production capture, handoff, and native mounts; bound fixture attempts, not OMP model/task scheduling.' });

    const intent = (actor: SharedAssignment): WorkspaceIntent => ({
      goalId: lease.goalId, runEpoch: lease.runEpoch, actorSid: actor.sid!, kind: 'contribution',
      expectedRevision: store.view().workspace!.goalRev, attemptId: actor.attemptId, opKey: crypto.randomUUID(),
      authRev: actor.authRev, mountGeneration: actor.generation, rootIdentity: actor.rootIdentity,
    });
    async function save(actor: SharedAssignment, path: string, value: string) {
      const call = crypto.randomUUID();
      await beginOperation(store, workspace, actor, call, [path]);
      const writeStartedAt = performance.now();
      await writeFile(join(actor.cwd!, path), value);
      const writeReturnedAt = performance.now();
      await waitForReleasedWriters(workspace, actor.group);
      assert.equal((await endOperation(store, workspace, actor, call, true)).status, 'succeeded');
      const confirmedAt = performance.now();
      assert.equal(text(actor.cwd!, path), value);
      return { call, attemptId: actor.attemptId, group: actor.group, path, writeStartedAt, writeReturnedAt, confirmedAt };
    }
    const author = actors[0]!;
    const competing = actors.find(actor => actor.group !== author.group);
    const saves = [];
    if (sample.workload === 'same-line') saves.push(await save(author, line, startLine.replace('third=0', 'third=9')));
    if (sample.workload === 'different-files') saves.push(await save(author, draft, 'unpublished private draft\n'));
    if (sample.workload === 'contention') {
      assert(competing);
      const attempts = await Promise.allSettled([
        save(competing, line, startLine.replace('first=0', 'first=2')),
        save(author, line, startLine.replace('first=0', 'first=1')),
      ]);
      for (const attempt of attempts) {
        if (attempt.status === 'rejected') throw attempt.reason;
        saves.push(attempt.value);
      }
    }
    if (sample.workload === 'user-during-landing') saves.push(await save(author, shared, 'landed once\n'));
    if (saves.length) emit({ type: 'private-work', sample, saves });

    const branches = () => store.view().groups!.map(({ groupId, head, syncedRev, mountGeneration, checkpointId }) =>
      ({ groupId, head, syncedRev, mountGeneration, checkpointId }));
    const refs = () => store.read((board, db) => readVersionRefs(db, board), lease);
    const readHistory = () => store.read((board, db) => realInputs(db, board), lease);
    const verify = (group: string, path: string, expected: string | null) => {
      const cwd = mounted.get(group)!.cwd;
      if (expected === null) assert(!present(cwd, path), `${group} retained removed ${path}`);
      else assert.equal(text(cwd, path), expected, `${group}: ${path}`);
    };
    const fanOut = () => syncConsumers(store, workspace, { lease, waitForSafePoint: false });
    async function releaseWriters() {
      for (const [group, fd] of writers) {
        await fd.close();
        writers.delete(group);
        await waitForReleasedWriters(workspace, group);
      }
    }
    async function propagate(verifyBusy: (group: string) => void) {
      const startedAt = performance.now();
      await Promise.all([fanOut(), fanOut()]); // Two independent callers for the same target.
      const firstPassReturnedAt = performance.now();
      const first = branches();
      const target = refs().shared.revision;
      for (const group of first) {
        if (writers.has(group.groupId)) {
          assert.notEqual(group.head, target);
          assert.notEqual(group.syncedRev, target);
          assert.equal(syncStatus(store, group.groupId, lease).reason, 'BUSY');
          verifyBusy(group.groupId);
        } else assert.equal(group.syncedRev, target, `${group.groupId} did not catch up while the busy group was held`);
      }
      await releaseWriters();
      const releasedAt = performance.now();
      if (busy.length) await fanOut();
      return { startedAt, firstPassReturnedAt, releasedAt, returnedAt: performance.now(), first };
    }

    async function operation(kind: string, change: () => readonly string[], verifyBusy: (group: string) => void) {
      // Oracle reads and SQL counting are outside the production-operation intervals.
      const old = enumerate(root);
      const before = { storage: durableCounts(root), refs: refs(), branches: branches(), realSteps: readHistory().length };
      using native = observeNative(workspace);
      for (const group of busy) writers.set(group, await open(join(mounted.get(group)!.cwd, heldPath), 'r+'));
      const heldAt = performance.now();
      const handles = (await workspace.status()).views;
      for (const group of busy) assert(handles[group]!.writableHandles > 0, `No live native writer for ${group}`);
      const readers = await mountedReaders(actors.map(actor => ({ id: actor.attemptId, cwd: actor.cwd! })), probe, probeText);
      let phase: Awaited<ReturnType<typeof propagate>>;
      let sampled: RealInputSettlement;
      let afterCapture: DurableCounts;
      let captureReturnedAt: number;
      const id = crypto.randomUUID();
      let userStartedAt: number, userReturnedAt: number;
      const sampleStarts: number[] = [];
      const expertRequests: Array<{ attemptId: string; opKey: string; startedAt: number; returnedAt: number }> = [];
      let rebaseStages = 0, covered = 0;
      try {
        userStartedAt = performance.now();
        const paths = change();
        userReturnedAt = performance.now();
        const beforeStatus = branches();
        const capture = settleRealInputs(store, { lease, paths, measure: true, onCoverage() { covered++; }, onProgress(progress) {
          if (progress.stage === 'sample' && progress.files === 0 && progress.batches === 0) sampleStarts.push(performance.now());
          if (progress.stage === 'rebase' && progress.files === 0 && progress.batches === 0) rebaseStages++;
        } });
        const probes = actors.map(async attempt => {
          const scope = intent(attempt);
          const startedAt = performance.now();
          const observation = await settleRealInputs(store, { expert: { attempt, intent: scope }, paths });
          expertRequests.push({ attemptId: attempt.attemptId, opKey: scope.opKey, startedAt, returnedAt: performance.now() });
          return observation;
        });
        const [captureResult, memberResults, read] = await Promise.allSettled([capture, Promise.allSettled(probes), readers.read()]);
        if (captureResult.status === 'rejected') throw captureResult.reason;
        if (read.status === 'rejected') throw read.reason;
        const batch = captureResult.value;
        captureReturnedAt = performance.now();
        sampled = batch;
        assert.deepEqual(batch.issues, []);
        assert.deepEqual(batch.deferred, []);
        assert.equal(covered, 1, 'One accepted coverage confirmation must serve this stable operation');
        assert.equal(sampleStarts.length, 1, 'Stable requests did not share one scanner sample');
        assert.equal(rebaseStages, 0);
        assert.equal(memberResults.status, 'fulfilled');
        for (const observation of memberResults.value) {
          if (observation.status === 'rejected') throw observation.reason;
          assert.deepEqual(observation.value.issues, []);
          assert.deepEqual(observation.value.deferred, []);
          assert.deepEqual(observation.value.scanStats, batch.scanStats, 'A member did not receive the common capture evidence');
        }
        assert.deepEqual(branches(), beforeStatus, 'Capture alone advanced a mounted group without a native install');
        afterCapture = durableCounts(root);
        phase = await propagate(verifyBusy);
      } finally { await readers.close(); }
      const after = refs(), nativeEvidence = native.evidence();
      const installed = branches();
      const changes = readHistory().slice(before.realSteps);
      assert.equal(changes.length, 1, 'Stable input did not create exactly one real revision');
      assert.equal(after.real.seq, before.refs.real.seq + 1);
      assert.equal(after.shared.seq, before.refs.shared.seq + 1);
      assert.equal(changes[0]!.revision, after.real.revision);
      assert.equal(changes[0]!.writebackId, undefined);
      const [event] = store.read((board, db) => mainlineSteps(db, board, before.refs.shared.revision, after.shared.revision), lease);
      assert(event && 'revision' in event && event.realRevision === after.real.revision);
      const disk = enumerate(root);
      assertProjection(root, store, disk);
      assert.deepEqual(changes[0]!.files.map(file => file.path).sort(), contentChanges(old, disk));
      if (kind === 'shared-file-write' || kind === 'same-line-disjoint-ranges') {
        assert.equal(sampled.scanStats.filesHashed, 1, 'Capture did not read exactly one changed source image');
        assert.equal(sampled.scanStats.bytesHashed, disk.paths.get(changes[0]!.files[0]!.path)!.entry.size);
        assert.equal(sampled.scanStats.objectsWritten, 1);
      }
      assert.equal(writers.size, 0);
      for (const [index, group] of installed.entries()) {
        const prior = before.branches[index]!;
        assert.equal(prior.groupId, group.groupId);
        assert.equal(group.syncedRev, after.shared.revision, group.groupId);
        assert.equal(group.head, after.shared.revision, group.groupId);
        assert.equal(group.mountGeneration, prior.mountGeneration, group.groupId);
        assert.notEqual(group.checkpointId, prior.checkpointId, group.groupId);
        const attempts = nativeEvidence.attempts.filter(event => event.group === group.groupId && event.returnedAt !== undefined);
        assert.equal(attempts.length, 1, `Wrong number of successful install replies for ${group.groupId}`);
        assert.equal(attempts[0]!.checkpointId, group.checkpointId);
        const returnedAt = attempts[0]!.returnedAt!;
        if (busy.includes(group.groupId)) assert(returnedAt >= phase.releasedAt);
        else assert(returnedAt <= phase.firstPassReturnedAt);
      }
      const afterApply = durableCounts(root);
      const repeatedAt = performance.now();
      await Promise.all([fanOut(), fanOut()]);
      assert.deepEqual(native.evidence(), nativeEvidence, 'An already-installed target touched a native group again');
      assert.deepEqual(durableCounts(root), afterApply);
      const overlap = readers.evidence();
      assert.equal(overlap.peakOpenReadHandles, sample.active);
      assert(overlap.peakOutstandingReadRequests > 1, 'Mounted read requests did not overlap at the caller boundary');
      assert(overlap.reads.every(read => read.openedAt <= sampleStarts[0]! && read.closedAt >= captureReturnedAt));
      assert(expertRequests.every(request => request.startedAt <= sampleStarts[0]! && request.returnedAt >= sampleStarts[0]!));
      emit({ type: 'operation', sample, id, kind, inputEventId: event.revision, realRevision: after.real.revision, sharedRevision: after.shared.revision,
        changedPaths: changes[0]!.files.map(file => file.path), userWork: { startedAt: userStartedAt, returnedAt: userReturnedAt },
        capture: { sampleStarts, returnedAt: captureReturnedAt, acceptedCoverage: covered, rebaseStages, expertRequests,
          extraSampleStages: sampleStarts.length - 1, nativeSourceReadOperations: null, hashOperations: null,
          safetyRereadOperations: null, oneSharedScanStats: sampled.scanStats, timing: sampled.timing,
          ...countDelta(before.storage, afterCapture), pageBuildAttempts: null },
        propagation: { ...phase, heldAt, nativeWritableHandlesAtStart: busy.map(group => ({ group, count: handles[group]!.writableHandles })),
          installed, confirmedInstalls: installed.length, ...nativeEvidence, ...countDelta(afterCapture, afterApply),
          slowestInstallReplyMs: Math.max(...nativeEvidence.attempts.flatMap(event => event.returnedAt === undefined ? [] : [event.returnedAt - userReturnedAt])),
          maxConfirmedPropagationUpperBoundMs: phase.returnedAt - userReturnedAt },
        repeatedVerification: { startedAt: repeatedAt, returnedAt: performance.now(), extraNativeCalls: 0 }, overlap });
    }

    async function handoff() {
      const content = sample.workload === 'contention' ? startLine.replace('first=0', 'first=1') : 'landed once\n';
      const path = sample.workload === 'contention' ? line : shared;
      const key = intent(author);
      using native = observeNative(workspace);
      const previous = { counts: durableCounts(root), steps: readHistory().length };
      const readers = await mountedReaders(actors.map(actor => ({ id: actor.attemptId, cwd: actor.cwd! })), probe, probeText);
      const originalStatus = workspace.status;
      const originalSample = workspace.sampleRealInputs;
      const samples: Array<{ startedAt: number; returnedAt: number; scan: RealInputSettlement }> = [];
      workspace.sampleRealInputs = async (request, signal) => {
        const { intent, ...scope } = request;
        const startedAt = performance.now();
        const scan = originalSample ? await originalSample.call(workspace, request, signal) :
          await sampleHandoffRealInputs(store, { ...scope, expert: { attempt: author, intent }, signal });
        samples.push({ startedAt, returnedAt: performance.now(), scan });
        return scan;
      };
      let userEdit: { wroteAt: number; writeStartedAt: number; confirmedAt: number; realRevision: string; sharedRevision: string;
        appliedStamp: bigint; scan: RealInputSettlement; pagesAndObjects: DurableDelta } | undefined;
      if (sample.workload === 'user-during-landing') workspace.status = async () => {
        if (!userEdit && store.read((board, db) => {
          const pending = board.publicationPending;
          return pending && publicationPlan(db, lease.goalId, pending.batchId)?.receipts.length === 1;
        })) {
          const appliedStamp = statSync(join(root, path), { bigint: true }).mtimeNs;
          const before = durableCounts(root);
          const writeStartedAt = performance.now();
          writeFileSync(join(root, user), 'wrote during landing\n');
          const wroteAt = performance.now();
          const scan = await reconcileRealInputs(store, { lease, paths: [user], measure: true });
          const confirmedAt = performance.now();
          const { real, shared } = refs();
          userEdit = { writeStartedAt, wroteAt, confirmedAt, realRevision: real.revision, sharedRevision: shared.revision,
            appliedStamp, scan, pagesAndObjects: countDelta(before, durableCounts(root)) };
        }
        return originalStatus.call(workspace);
      };
      const payload = { outcome: 'ready' as const, paths: [path], summary: 'Publish selected mounted work', evidence: ['Observed private bytes before handoff'] };
      const startedAt = performance.now();
      let result: WorkspaceReceipt;
      try {
        const [publication, read] = await Promise.allSettled([
          publishContribution(store, workspace, author, key, payload), readers.read(),
        ]);
        if (publication.status === 'rejected') throw publication.reason;
        if (read.status === 'rejected') throw read.reason;
        result = publication.value;
      } finally {
        workspace.status = originalStatus;
        await readers.close();
      }
      const returnedAt = performance.now();
      assert.equal(result.state, 'succeeded', JSON.stringify(result));
      const history = readHistory().slice(previous.steps);
      const landed = store.view().publications!.at(-1)!;
      const installed = branches();
      const target = refs().shared.revision;
      assert.equal(target, landed.publishedRev);
      assert.equal(history.at(-1)?.writebackId, landed.batchId);
      const event = collaborationBoard(store, { groupId: author.group, view: 'diff' }).items
        .find(item => item.kind === 'published' && item.batchId === landed.batchId);
      assert(event, 'Missing durable publication notice for the landed batch');
      assert.equal(text(root, path), content);
      assert.deepEqual(landed.diskReceipts.map(receipt => receipt.path), [path]);
      if (sample.workload === 'user-during-landing') {
        assert(userEdit, 'No edit was captured after an actual worktree write receipt');
        assert.equal(statSync(join(root, path), { bigint: true }).mtimeNs, userEdit.appliedStamp);
        assert.deepEqual(history.map(step => [step.writebackId, step.files.map(file => file.path)]), [[undefined, [user]], [landed.batchId, [path]]]);
        assert.equal(history[0]!.revision, userEdit.realRevision);
        assert.equal(landed.previousRev, userEdit.sharedRevision);
        for (const id of ids) { verify(id, path, content); verify(id, user, 'wrote during landing\n'); }
      } else {
        assert.equal(history.length, 1);
        assert(competing);
        const conflict = syncStatus(store, competing.group, lease);
        assert.equal(conflict.status, 'conflict');
        assert.notEqual(conflict.head, landed.publishedRev);
        assert(conflict.conflicts?.some(item => item.kind === 'overlap' && item.relation === 'cross-group' && item.paths.includes(path) &&
          item.contributors.some(source => source.member === author.member) && item.contributors.some(source => source.member === competing.member)),
        JSON.stringify(conflict));
        for (const id of ids) verify(id, path, id === competing.group ? startLine.replace('first=0', 'first=2') : content);
      }
      for (const group of installed) {
        if (sample.workload === 'contention' && group.groupId === competing?.group) continue;
        assert.equal(group.head, target, group.groupId);
        assert.equal(group.syncedRev, target, group.groupId);
      }
      const after = durableCounts(root);
      const current = native.evidence();
      const priorSampleCount = samples.length;
      const repeatedAt = performance.now();
      try { assert.equal((await publishContribution(store, workspace, author, key, payload)).state, 'succeeded'); }
      finally { workspace.sampleRealInputs = originalSample; }
      const repeatReturnedAt = performance.now();
      const repeated = native.evidence();
      assert.equal(samples.length, priorSampleCount, 'Replay repeated worktree capture');
      assert.deepEqual(readHistory().slice(previous.steps), history, 'Replay repeated the worktree effect');
      assert.deepEqual(durableCounts(root), after, 'Replay wrote catalog objects or version pages');
      assert.deepEqual(repeated.attempts, current.attempts, 'Replay installed a group again');
      assertProjection(root, store, enumerate(root), { receiptPaths: [path] });
      emit({ type: 'handoff', sample, operationKey: key.opKey, batchId: landed.batchId, eventId: event.eventId, startedAt, returnedAt,
        receipts: landed.diskReceipts, totalHandoffWindow: countDelta(previous.counts, after),
        userWork: userEdit && { startedAt: userEdit.writeStartedAt, wroteAt: userEdit.wroteAt, confirmedAt: userEdit.confirmedAt,
          realRevision: userEdit.realRevision, sharedRevision: userEdit.sharedRevision, capture: userEdit.scan.scanStats, ...userEdit.pagesAndObjects },
        capture: { requests: samples, publicationInternalSourceReads: null, hashOperations: null, competitionResamples: null,
          safetyRereads: null, pageBuildAttempts: null },
        propagation: { installed, confirmedTargetGroups: installed.filter(group => group.syncedRev === target).length, ...current,
          slowestInstallReplyFromHandoffStartMs: current.attempts.reduce((max, event) => Math.max(max, (event.returnedAt ?? startedAt) - startedAt), 0) },
        overlap: readers.evidence(),
        repeatedVerification: { startedAt: repeatedAt, returnedAt: repeatReturnedAt, extraInstalls: 0,
          extraHandoffCaptureRequests: 0, captureCalls: repeated.verificationCalls.capture - current.verificationCalls.capture,
          checkpointCalls: repeated.verificationCalls.checkpoint - current.verificationCalls.checkpoint,
          inspectCalls: repeated.verificationCalls.inspect - current.verificationCalls.inspect } });
    }

    const setShared = () => {
      repo.write(shared, 'changed shared input\n');
      return [shared];
    };
    switch (sample.workload) {
      case 'empty-branch':
      case 'different-files':
        await operation('shared-file-write', setShared, id => verify(id, shared, 'shared before\n'));
        for (const id of ids) {
          verify(id, shared, 'changed shared input\n');
          verify(id, draft, sample.workload === 'different-files' && id === author.group ? 'unpublished private draft\n' : 'draft before\n');
        }
        assert.equal(text(root, draft), 'draft before\n');
        break;
      case 'same-line':
        await operation('same-line-disjoint-ranges', () => {
          repo.write(line, startLine.replace('first=0', 'first=7'));
          return [line];
        }, id => verify(id, line, startLine));
        for (const id of ids) verify(id, line, startLine.replace('first=0', 'first=7').replace('third=0', id === author.group ? 'third=9' : 'third=0'));
        assert.equal(text(root, line), startLine.replace('first=0', 'first=7'));
        break;
      case 'directory-replace':
        await operation('move-and-replace-directory', () => {
          renameSync(join(root, tree), join(root, 'moved-tree'));
          repo.write(tree, 'regular file at old directory path\n');
          return [tree, 'moved-tree'];
        }, id => verify(id, `${tree}/old.txt`, 'old subtree\n'));
        for (const id of ids) {
          verify(id, tree, 'regular file at old directory path\n');
          verify(id, `${tree}/old.txt`, null);
          verify(id, 'moved-tree/old.txt', 'old subtree\n');
        }
        break;
      case 'dependency-reinstall':
        await operation('dependency-uninstall', () => {
          rmSync(join(root, dependency), { recursive: true });
          return [`${dependency}/old.js`];
        }, id => verify(id, `${dependency}/old.js`, 'exports.retired = 1;\n'));
        for (const id of ids) verify(id, dependency, null);
        await operation('dependency-reinstall', () => {
          repo.write(`${dependency}/index.js`, 'exports.value = 2;\n');
          repo.write(`${dependency}/new.js`, 'exports.current = 2;\n');
          return [dependency];
        }, id => verify(id, dependency, null));
        for (const id of ids) {
          assert.deepEqual(readdirSync(join(mounted.get(id)!.cwd, dependency)).sort(), ['index.js', 'new.js']);
          verify(id, `${dependency}/index.js`, 'exports.value = 2;\n');
          verify(id, `${dependency}/new.js`, 'exports.current = 2;\n');
        }
        break;
      case 'contention':
      case 'user-during-landing':
        await handoff();
        break;
    }
    repo.checkGit();
    store.mutate(board => { for (const actor of actors) closeAttempt(board, actor, 'interrupt'); }, lease);
    const { instance } = await workspace.status();
    await workspace.close();
    provider = undefined;
    store.clearProvider(lease, instance);
    store.releaseCoordinator(lease);
    emit({ type: 'correctness', sample, groupsVerified: ids.length, activeAttempts: actors.length, gitUnchanged: true });
  } finally {
    try {
      await Promise.allSettled([...writers.values()].map(fd => fd.close()));
      await provider?.close();
    } finally { store.close(); }
  }
}

function selection<T extends string>(value: string, available: readonly T[]): T[] {
  const requested = value.split(',') as T[];
  assert(requested.every(item => available.includes(item)) && new Set(requested).size === requested.length, `Choose from ${available.join(',')}: ${value}`);
  return requested;
}

assert.equal(process.env.OMP_CONDUCTOR_LIVE, '1', 'Set OMP_CONDUCTOR_LIVE=1 for real mounted propagation');
if (process.argv[2] === '--case') await run(JSON.parse(process.argv[3]!) as Sample);
else {
  const [, , option = 'both', groups = '1,10,100', active = '8,16,32', work = workloads.join(',')] = process.argv;
  const smoke = option === '--smoke';
  const selectedModes = smoke ? selection(process.argv[3] ?? 'local', modes) : option === 'both' ? modes : selection(option, modes);
  const samples: Sample[] = [];
  for (const mode of selectedModes) {
    if (smoke) {
      samples.push({ mode, groups: 1, active: 2, workload: 'empty-branch', topology: 'concentrated' },
        { mode, groups: 3, active: 3, workload: 'different-files', topology: 'busy-subset' });
      continue;
    }
    for (const logical of selection(groups, ['1', '10', '100'])) for (const participants of selection(active, ['8', '16', '32'])) {
      for (const topology of topologies) for (const workload of selection(work, workloads)) {
        // A multi-branch topology needs distinct groups. The cross-group handoff
        // requires two actual authors; the late user fixture measures a separate
        // overlap with writeback, not an additional busy-branch wait.
        if (logical === '1' && topology !== 'concentrated' ||
            workload === 'contention' && topology !== 'distributed' ||
            workload === 'user-during-landing' && topology === 'busy-subset') continue;
        samples.push({ mode, groups: Number(logical), active: Number(participants), topology, workload });
      }
    }
  }
  assert(samples.length, 'No applicable cases match the chosen group counts and workloads');
  emit({ type: 'matrix', smoke, samples: samples.length,
    exclusions: 'One group cannot be distributed or a busy subset. Cross-group contention needs separate author groups; busy handle and user-during-landing are separate cases.',
    focusedCompanions: [
      'bun test tests/dependency-lifecycle.test.ts -t "ignored npm inputs remain versioned"',
      'bun test tests/p1-publication.test.ts -t "a disjoint input during final verification"',
      'bun test tests/p1-host.test.ts -t "handoff waits for clean siblings"',
      'bun test tests/p1-sync.test.ts -t "a stale overlap is recomputed"',
      'bun test tests/real-watch-watermark.test.ts -t "a newer event invalidates a shared staged image"',
    ],
    attribution: 'Each case owns an isolated fixture, store and provider. Timings include caller windows, not kernel scheduling. Native verification calls are not source reads. Null means not observable; durable page/object deltas are not build attempts.' });
  const sharedCost = new Map<string, { active: number; cost: SharedCost }>();
  for (const sample of samples) {
    const child = Bun.spawn([process.execPath, fileURLToPath(import.meta.url), '--case', JSON.stringify(sample)],
      { stdout: 'pipe', stderr: 'inherit', windowsHide: true });
    const [output, exit] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    process.stdout.write(output);
    assert.equal(exit, 0, `Invalid propagation sample: ${JSON.stringify(sample)}`);
    let correct = false;
    for (const line of output.trim().split('\n')) {
      const record = JSON.parse(line) as { type: string; kind?: string; capture?: SharedCost };
      if (record.type === 'correctness') correct = true;
      if (record.type !== 'operation') continue;
      const { acceptedCoverage, oneSharedScanStats, newCatalogObjects, newImmutablePages } = record.capture!;
      const key = `${sample.mode}/${sample.groups}/${sample.topology}/${sample.workload}/${record.kind}`;
      const cost = { acceptedCoverage, oneSharedScanStats, newCatalogObjects, newImmutablePages };
      const first = sharedCost.get(key);
      if (!first) sharedCost.set(key, { active: sample.active, cost });
      else {
        assert.deepEqual(cost, first.cost, `Shared capture/version work changed between ${first.active} and ${sample.active} active experts: ${key}`);
        emit({ type: 'equal-shared-work', scenario: key, active: [first.active, sample.active], cost });
      }
    }
    assert(correct, 'Case did not complete consumer verification');
  }
}
