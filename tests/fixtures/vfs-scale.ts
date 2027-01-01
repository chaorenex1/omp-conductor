import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, statfsSync } from 'node:fs';
import { open, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { processOwnerState } from '../../src/storage/process-identity.ts';
import { assertStoppedWorkspaceCheckpoint, nativeWorkspaceGroup, stoppedWorkspaceTail,
  type Workspace, type WorkspaceCheckpoint, type WorkspaceEntry, type WorkspaceStats, type WorkspaceStatus } from '../../src/workspace/workspace.ts';
import { commit, git, gitText, repository } from './git-baseline.ts';
import { stateDb } from './git-baseline-storage.ts';
import { verifyPinnedWrites } from './vfs-measure-native.ts';
import { duringSampling, latencySummary, observe, processMeter, timed, type LatencySummary, type ProcessSample, type SystemCacheSample } from './vfs-measure.ts';
import { adviseColdRead, digestFile, sampleStorage, storageStats, withStorageFixture } from './vfs-storage.ts';
import type { VfsCaseContext } from './vfs-evidence.ts';

const blockBytes = 64 * 1024;
const writeWindowBytes = 4 * blockBytes;
const patternSeed = 0x23451e1c;
const generation = 1;
const main = 'scale-main';
const marker = 'ack.txt';
const phaseSizes = [1, 2, 4] as const;
const groups = Array.from({ length: phaseSizes.at(-1)! }, (_, index) => `scale-${index + 1}`);
const settleMs = 15_000;

type Body = { bytes: number; digest: string };
type UniqueBody = Body & { writes: number };
type WriteHooks = { opened?(): Promise<void>; written?(bytes: number): void | Promise<void> };
type GitInput = Body & { name: string; oid: string; streamId: number };
type Actor = { group: string; cwd: string; rootIdentity: string; text: string };
type ScaleProcessSample = { stage: string; elapsedMs: number; provider: ProcessSample | null; host: ProcessSample | null;
  systemCache: SystemCacheSample | null };
type PhaseWrite = { group: string; name: string; streamId: number; body: UniqueBody; writeEndMs: number;
  git: { value: Body; elapsedMs: number } };
type PhaseResult = { openViews: WorkspaceStatus; writes: PhaseWrite[]; capture: { value: WorkspaceCheckpoint; elapsedMs: number };
  captureText: string; captureStartMs: number; acknowledgedAtPressure: number; visibleSizesAtPressure: number[];
  before: WorkspaceStats; after: WorkspaceStats; elapsedMs: number;
  gitLatency: LatencySummary };

/** Each completed block is distinct by (streamId, block index), even if the filler PRNG collides. */
export async function writeUniqueFile(path: string, bytes: number, streamId: number, hooks?: WriteHooks): Promise<UniqueBody> {
  assert(Number.isSafeInteger(bytes) && bytes >= blockBytes && bytes % blockBytes === 0 && bytes / blockBytes <= 0xffffffff);
  assert(Number.isInteger(streamId) && streamId > 0 && streamId <= 0xffffffff);
  const buffer = Buffer.allocUnsafeSlow(Math.min(writeWindowBytes, bytes));
  const words = new Uint32Array(buffer.buffer, buffer.byteOffset, buffer.length / 4);
  const hash = createHash('sha256');
  let writes = 0;
  const fd = await open(path, 'wx', 0o644);
  try {
    if (hooks?.opened) await hooks.opened();
    for (let position = 0; position < bytes;) {
      const length = Math.min(buffer.length, bytes - position);
      for (let offset = 0; offset < length; offset += blockBytes) {
        const block = (position + offset) / blockBytes + 1;
        buffer.writeUInt32LE(streamId, offset);
        buffer.writeUInt32LE(block, offset + 4);
        let word = (patternSeed ^ Math.imul(streamId, 0x9e3779b1) ^ Math.imul(block, 0x85ebca6b)) || 1;
        const end = (offset + blockBytes) / 4;
        for (let i = offset / 4 + 2; i < end; ++i) {
          word ^= word << 13;
          word ^= word >>> 17;
          word ^= word << 5;
          words[i] = word;
        }
      }
      const { bytesWritten } = await fd.write(buffer, 0, length, position);
      assert.equal(bytesWritten, length, `short write to ${path} at ${position}`);
      hash.update(buffer.subarray(0, length));
      position += bytesWritten;
      ++writes;
      const pause = hooks?.written?.(position);
      if (pause) await pause;
    }
  } finally { await fd.close(); }
  return { bytes, digest: hash.digest('hex'), writes };
}

export function assertBudget(stats: WorkspaceStats, limit: number) {
  const budget = stats.budget;
  assert.equal(budget.limitBytes, limit, 'All views must use the original provider-wide budget');
  const admitted = budget.peak.usedBytes + budget.peak.reservedBytes;
  assert(admitted > 0 && admitted <= limit, `Synchronized budget peak ${admitted} exceeded ${limit}`);
  assert(budget.usedPeak.usedBytes >= budget.current.usedBytes);
  assert(budget.reservedPeak.reservedBytes >= budget.current.reservedBytes);
  assert(budget.pinnedPeak.pinnedBytes >= budget.current.pinnedBytes);
  for (const point of [budget.current, budget.peak, budget.usedPeak, budget.reservedPeak, budget.pinnedPeak]) {
    const classes = Object.values(point.byClass);
    assert.equal(classes.length, 4);
    assert.equal(point.usedBytes, classes.reduce((sum, item) => sum + item.usedBytes, 0));
    assert.equal(point.reservedBytes, classes.reduce((sum, item) => sum + item.reservedBytes, 0));
    assert.equal(point.pinnedBytes, classes.reduce((sum, item) => sum + item.pinnedBytes, 0));
    assert(classes.every(item => item.pinnedBytes <= item.usedBytes));
    assert(point.completionBytes <= budget.completionLimitBytes);
    assert(point.usedBytes + point.reservedBytes <= admitted);
  }
  return admitted;
}

async function drained(provider: Workspace, branches: readonly string[], idleControlBytes?: number) {
  return observe('writers, queued requests, or reservations did not drain', async () => {
    const status = await provider.status();
    for (const branch of branches) {
      const view = status.views[branch];
      assert(view, `missing expected ${branch} view`);
      assert.equal(view.ioFault, undefined, `unexpected stored I/O failure in ${branch}`);
      if (view.writableHandles !== 0) return;
    }
    const stats = await storageStats(provider);
    const { current, queuedRequests } = stats.budget;
    // Control frame storage is committed for the provider lifetime, but its pin must
    // retire before idle stats. Any additional completion use must drain to baseline.
    if (queuedRequests || current.reservedBytes || current.pinnedBytes ||
        (idleControlBytes !== undefined && current.completionBytes !== idleControlBytes)) return;
    return { status, stats };
  }, settleMs);
}

function assertBody(actual: Body, expected: Body, label: string) {
  assert.deepEqual(actual, { bytes: expected.bytes, digest: expected.digest }, label);
}

function assertCapture(changes: readonly WorkspaceEntry[], text: string) {
  assert.deepEqual(changes.map(({ path, object, size }) => ({ path, object, size })),
    [{ path: marker, object: createHash('sha256').update(text).digest('hex'), size: Buffer.byteLength(text) }],
    'Capture did not preserve exactly the ordinary acknowledged content');
}

function virtualVersions(root: string) {
  using db = stateDb(root);
  const tableExists = db.query('SELECT 1 FROM sqlite_schema WHERE type = \'table\' AND name = ?');
  // The bare fixture opens native views, not host save/submit tools. The host
  // creates these tables lazily; distinguish an absent table from an empty one.
  return {
    roots: tableExists.get('workspace_version_roots')
      ? db.query('SELECT goal_id, revision FROM workspace_version_roots ORDER BY goal_id, revision').all() : null,
    operations: tableExists.get('workspace_branch_operations')
      ? db.query('SELECT goal_id, group_id, kind, op_key FROM workspace_branch_operations ORDER BY goal_id, group_id, kind, op_key').all() : null,
  };
}

async function loadPhase(provider: Workspace, actors: Actor[], inputs: GitInput[], active: number, phaseBytes: number,
  coordinatorCwd: string, limit: number, idleControlBytes: number, sample: (stage: string, details?: boolean) => Promise<void>): Promise<PhaseResult> {
  const heldPath = join(coordinatorCwd, `capture-lock-${active}.tmp`);
  const captureText = `new ordinary mainline capture under ${active} concurrent writers\n`;
  const name = `payload-${active}.tmp`;
  const allOpen = Promise.withResolvers<void>();
  const allAtPause = Promise.withResolvers<void>();
  const go = Promise.withResolvers<void>();
  const continueAfterCapture = Promise.withResolvers<void>();
  const final = active === groups.length;
  const pauseAfter = final ? phaseBytes - writeWindowBytes : phaseBytes;
  const acknowledgedAtPressure = pauseAfter * active;
  if (final) assert(acknowledgedAtPressure > limit && phaseBytes > pauseAfter);
  const captureGuard = await open(heldPath, 'wx', 0o644);
  let opened = 0, paused = 0;
  const start = performance.now();
  const tasks = actors.slice(0, active).map(async ({ group, cwd }, index) => {
    const git = inputs[index]!;
    const readPath = join(cwd, git.name);
    const streamId = active * 100 + index + 1;
    const write = writeUniqueFile(join(cwd, name), phaseBytes, streamId, {
      async opened() {
        if (++opened === active) allOpen.resolve();
        await go.promise;
      },
      written(bytes) {
        if (bytes !== pauseAfter) return;
        if (++paused === active) allAtPause.resolve();
        return continueAfterCapture.promise;
      },
    }).then(body => ({ body, writeEndMs: performance.now() - start })).catch(error => {
      allOpen.reject(error);
      allAtPause.reject(error);
      throw error;
    });
    const reading = go.promise.then(() => timed(() => digestFile(readPath)));
    const [written, read] = await Promise.allSettled([write, reading]);
    if (written.status === 'rejected') throw written.reason;
    if (read.status === 'rejected') throw read.reason;
    assertBody(read.value.value, git, `Git-backed read in ${group}`);
    return { group, name, streamId, ...written.value, git: read.value };
  });
  const pending = Promise.allSettled(tasks);
  // Rejections are consumed even if admission fails before the write barrier.
  void allAtPause.promise.catch(() => {});
  try {
    await allOpen.promise;
    const openViews = await observe(`expected ${active} simultaneous mounted writer handles`, async () => {
      const status = await provider.status();
      return actors.slice(0, active).every(actor => {
        const view = status.views[actor.group];
        return view?.rootIdentity === actor.rootIdentity && view.writableHandles > 0;
      }) ? status : undefined;
    }, settleMs);
    const before = await storageStats(provider);
    assertBudget(before, limit);
    await sample(`phase-${active}-writers-open`);
    go.resolve();
    await allAtPause.promise;
    const visibleSizesAtPressure = [];
    for (const { group } of actors.slice(0, active)) {
      const [file] = await provider.inspect(group, [name]);
      assert(file && file.size === pauseAfter, `The mounted write prefix was not visible in the exact ${group} provider view`);
      visibleSizesAtPressure.push(file.size);
    }
    await sample(`phase-${active}-pressure`, final);
    await writeFile(join(coordinatorCwd, marker), captureText);
    await observe('scoped capture still has an intersecting writer', async () => {
      const status = await provider.status();
      return status.views[main]?.writableHandles === 1 ? status : undefined;
    }, settleMs);
    const captureStartMs = performance.now() - start;
    // The unrelated writer stays open during scoped capture. The four actors have
    // already acknowledged more than the total budget; resume their final windows
    // only once capture is in flight.
    const pendingCapture = timed(() => provider.capture(main, [marker]));
    continueAfterCapture.resolve();
    const capture = await pendingCapture;
    assertCapture(capture.value.changes, captureText);
    const outcomes = await pending;
    const writes = outcomes.map(result => {
      if (result.status === 'rejected') throw result.reason;
      return result.value;
    });
    const after = (await drained(provider, actors.slice(0, active).map(actor => actor.group), idleControlBytes)).stats;
    assertBudget(after, limit);
    assert(after.gitResponses > before.gitResponses && after.gitReadBytes > before.gitReadBytes,
      `Phase ${active} used no observed Git-backed provider reads`);
    if (final) assert(writes.every(write => write.writeEndMs > captureStartMs), 'Capture did not overlap active writes');
    return { openViews, writes, capture, captureText, captureStartMs, acknowledgedAtPressure, visibleSizesAtPressure,
      before, after, elapsedMs: performance.now() - start,
      gitLatency: latencySummary(writes.map(write => write.git.elapsedMs)) };
  } finally {
    go.resolve();
    continueAfterCapture.resolve();
    await pending;
    await captureGuard.close();
    await unlink(heldPath);
  }
}

export async function case10(ctx: VfsCaseContext): Promise<void> {
  const seeded: GitInput[] = [];
  await withStorageFixture(async root => {
    repository(root, { '.gitignore': '*.tmp\n', [marker]: 'baseline\n' });
    let count = 0;
    for (const size of phaseSizes) for (let actor = 0; actor < size; actor++) {
      const name = `tracked-${size}-${actor + 1}.bin`;
      const streamId = ++count;
      const { bytes, digest } = await writeUniqueFile(join(root, name), 2 * blockBytes, streamId);
      seeded.push({ name, streamId, oid: '', bytes, digest });
    }
    git(root, 'add', '--', ...seeded.map(input => input.name));
    commit(root);
    const tree = gitText(root, 'ls-tree', 'HEAD').split('\n');
    for (const input of seeded) {
      const row = tree.find(entry => entry.endsWith(`\t${input.name}`));
      assert(row, `Missing committed Git input ${input.name}`);
      input.oid = row.slice(row.lastIndexOf(' ', row.indexOf('\t')) + 1, row.indexOf('\t'));
      assert.match(input.oid, /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/);
    }
    assert.equal(new Set(seeded.map(input => input.oid)).size, seeded.length);
  }, async fixture => {
    const volume = statfsSync(fixture.root);
    const head = gitText(fixture.root, 'rev-parse', 'HEAD');
    const realStatus = gitText(fixture.root, 'status', '--porcelain');
    const versions = virtualVersions(fixture.root);
    ctx.record('inputs', { root: fixture.root, baseline: fixture.baseline.tree, head, realStatus, versions, seeded, patternSeed, blockBytes,
      writeWindowBytes, volume: { type: volume.type, blockBytes: volume.bsize, availableBytes: volume.bsize * volume.bavail } });
    const provider = await fixture.mount();
    const owner = fixture.identity(provider);
    using meter = processMeter();
    const start = performance.now();
    const home = await provider.openView(main, generation);
    const initial = await drained(provider, [main]);
    assert.equal(initial.status.pid, owner.pid);
    assert.equal(initial.status.views[main]?.rootIdentity, home.rootIdentity);
    assert.notEqual(home.cwd, fixture.root);
    const mounted = statfsSync(home.cwd);
    const limit = initial.stats.budget.limitBytes;
    const idleControlBytes = initial.stats.budget.current.completionBytes;
    assert(Number.isSafeInteger(limit) && limit > 0);
    assertBudget(initial.stats, limit);
    const perActor = (Math.floor(limit / groups.length / writeWindowBytes) + 2) * writeWindowBytes;
    assert(volume.bsize * volume.bavail >= 2 * (perActor * groups.length + seeded.length * 2 * blockBytes),
      'The disposable fixture volume does not have enough space for the runtime-sized workload');
    const processSample = (stage: string, details: boolean): ScaleProcessSample => ({ stage, elapsedMs: performance.now() - start,
      provider: meter.sample(owner.pid, { identity: owner.identity, details }), host: meter.sample(process.pid, { details }),
      systemCache: details ? meter.systemCache() : null });
    const activeSamples: { process: ScaleProcessSample; stats: WorkspaceStats }[] = [];
    const activeSample = async (stage: string, details = false) => {
      const process = processSample(stage, details);
      assert(process.provider?.rssBytes && process.host?.rssBytes, 'Could not sample the live provider and fixture host');
      const stats = await storageStats(provider);
      assertBudget(stats, limit);
      activeSamples.push({ process, stats });
      if (details) assert(stats.temporaryUsedBytes > initial.stats.temporaryUsedBytes,
        'No live spill backing at the deterministic write pressure point');
    };
    ctx.record('initial', { owner, ...initial, idleControlBytes, mounted: { filesystem: mounted.type, blockBytes: mounted.bsize },
      process: processSample('initial', true), storage: await sampleStorage(fixture) });
    const actors: Actor[] = [];
    const firstText = 'acknowledged ordinary mainline content before budget pressure\n';
    await writeFile(join(home.cwd, marker), firstText);
    await drained(provider, [main], idleControlBytes);
    const prePressureMain = await provider.checkpoint(main);
    assertCapture(prePressureMain.changes, firstText);
    const phases: PhaseResult[] = [];
    let previousCaptureId = prePressureMain.id;
    let offset = 0;
    try {
      for (const size of phaseSizes) {
        while (actors.length < size) {
          const group = groups[actors.length]!;
          const root = await provider.openView(group, generation);
          const text = `ordinary acknowledged write to ${group}\n`;
          await writeFile(join(root.cwd, marker), text);
          actors.push({ group, ...root, text });
        }
        const groupIdentities = actors.map(actor => actor.rootIdentity);
        assert.equal(new Set(groupIdentities).size, actors.length, 'Fixture did not open independent native branch identities');
        const inputs = seeded.slice(offset, offset + size);
        offset += size;
        const phaseBytes = size === groups.length ? perActor : writeWindowBytes;
        const phase = await duringSampling(() => loadPhase(provider, actors, inputs, size, phaseBytes, home.cwd, limit, idleControlBytes, activeSample),
          () => activeSample(`phase-${size}-in-flight`));
        assert.equal(phase.openViews.instance, initial.status.instance);
        assert.equal(phase.openViews.epoch, initial.status.epoch);
        assert.notEqual(phase.capture.value.id, previousCaptureId, 'Capture did not materialize a new ordinary change under pressure');
        previousCaptureId = phase.capture.value.id;
        phases.push(phase);
        ctx.record(`phase-${size}`, phase);
      }
    } finally { ctx.record('pressure-samples', activeSamples); }
    const last = phases.at(-1)!;
    const written = last.writes.reduce((sum, write) => sum + write.body.bytes, 0);
    assert(written > limit, 'The four concurrently active branches did not write more than the actual provider budget');
    assert(new Set(last.writes.map(write => write.body.digest)).size === actors.length, 'Pressure data was duplicated across branches');
    for (let i = 0; i < phases.length; ++i) {
      const sample = phases[i]!;
      assert(sample.after.budget.peak.sequence >= sample.before.budget.peak.sequence);
      if (i) assert(sample.before.budget.peak.sequence >= phases[i - 1]!.after.budget.peak.sequence,
        'Opening another view reset the ledger high water');
    }
    const stable = await drained(provider, [main, ...groups], idleControlBytes);
    assert(stable.stats.temporaryWriteBytes > initial.stats.temporaryWriteBytes && stable.stats.temporaryUsedBytes > 0,
      'The pressure workload did not spill to a real temporary pool');
    assert(stable.stats.temporaryAllocatedBytes === null || stable.stats.temporaryAllocatedBytes > 0,
      'A reported physical pool allocation did not back the live extents');
    ctx.record('stable', { ...stable, process: processSample('stable', true), storage: await sampleStorage(fixture), written, limit });

    const persisted = [];
    for (const actor of actors) {
      const expected = phases.flatMap(phase => phase.writes.filter(write => write.group === actor.group));
      for (const write of expected) {
        const path = join(actor.cwd, write.name);
        assert.equal(lstatSync(join(fixture.root, write.name), { throwIfNoEntry: false }), undefined,
          'An ignored mounted write leaked to the physical worktree');
        const fd = await open(path, 'r');
        try {
          const cacheAdvice = adviseColdRead(fd.fd);
          const hash = createHash('sha256');
          let bytes = 0;
          const buffer = Buffer.allocUnsafe(writeWindowBytes);
          for (;;) {
            const { bytesRead } = await fd.read(buffer, 0, buffer.length, bytes);
            if (!bytesRead) break;
            hash.update(buffer.subarray(0, bytesRead));
            bytes += bytesRead;
          }
          const body = { bytes, digest: hash.digest('hex') };
          assertBody(body, write.body, `Acknowledged spilled bytes of ${actor.group}/${write.name}`);
          ctx.record(`readback-${actor.group}-${write.name}`, { ...body, cacheAdvice });
        } finally { await fd.close(); }
      }
      const checkpoint = await provider.checkpoint(actor.group);
      assertCapture(checkpoint.changes, actor.text);
      assert.equal(await readFile(join(actor.cwd, marker), 'utf8'), actor.text);
      persisted.push({ group: actor.group, checkpoint });
    }
    assert.equal(await readFile(join(fixture.root, marker), 'utf8'), 'baseline\n');
    assert.equal(gitText(fixture.root, 'rev-parse', 'HEAD'), head, 'Pressure and native capture advanced real Git');
    assert.equal(gitText(fixture.root, 'status', '--porcelain'), realStatus, 'Mounted writes escaped to the real checkout');
    const verified = (await drained(provider, [main, ...groups], idleControlBytes)).stats;
    assert(verified.temporaryReadBytes > stable.stats.temporaryReadBytes, 'No real temporary pool reads during acknowledged-byte verification');
    for (const phase of phases) for (const write of phase.writes) {
      const actor = actors.find(candidate => candidate.group === write.group)!;
      await unlink(join(actor.cwd, write.name));
    }
    for (const saved of persisted) {
      const repeat = await provider.checkpoint(saved.group);
      assert.deepEqual(repeat.changes, saved.checkpoint.changes, 'Deleting ignored bytes changed recoverable content');
      saved.checkpoint = repeat;
    }
    const acceptedMain = await provider.checkpoint(main);
    assertCapture(acceptedMain.changes, last.captureText);
    const released = await observe('the last private/temporary references or pending extents stayed allocated', async () => {
      const sample = await drained(provider, [main, ...groups], idleControlBytes);
      const { stats } = sample;
      return stats.temporaryUsedBytes === initial.stats.temporaryUsedBytes && stats.temporaryLiveExtents === initial.stats.temporaryLiveExtents &&
        stats.temporaryPendingBytes === initial.stats.temporaryPendingBytes && stats.temporaryPendingExtents === initial.stats.temporaryPendingExtents &&
        stats.privateResidentBytes === initial.stats.privateResidentBytes && stats.privateBufferBytes === initial.stats.privateBufferBytes &&
        stats.budget.current.byClass.privatePayload.usedBytes === initial.stats.budget.current.byClass.privatePayload.usedBytes ? sample : undefined;
    }, settleMs);
    assertBudget(released.stats, limit);
    ctx.record('last-reference-released', { ...released, process: processSample('last-reference-released', true),
      storage: await sampleStorage(fixture), persisted });
    await fixture.close(provider);
    const stopped = await observe('The exact provider did not exit on unload', () => {
      const state = processOwnerState(owner.pid, owner.identity);
      return state === 'stopped' ? state : undefined;
    }, settleMs);
    assert.equal(lstatSync(initial.status.mountRoot, { throwIfNoEntry: false }), undefined, 'The unloaded mount root still exists');
    for (const { group, checkpoint } of [...persisted, { group: main, checkpoint: acceptedMain }]) {
      const nativeGroup = nativeWorkspaceGroup(group, fixture.teamId);
      const tail = stoppedWorkspaceTail(fixture.root, fixture.baseline.tree, nativeGroup);
      assert(tail && !tail.dirty && tail.id === checkpoint.id && tail.generation === generation, `Bad stopped receipt for ${group}`);
      assertStoppedWorkspaceCheckpoint(fixture.root, fixture.baseline.tree, nativeGroup, tail);
    }
    const unload = processSample('unloaded', true);
    assert.equal(unload.provider, null);
    const afterVersions = virtualVersions(fixture.root);
    assert.deepEqual(afterVersions, versions, 'Capture/checkpoint created a virtual commit or branch operation');
    ctx.record('unloaded', { owner, stopped, process: unload, versions: afterVersions, storage: await sampleStorage(fixture) });
  });
  await verifyPinnedWrites(ctx);
}
