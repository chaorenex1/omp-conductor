import assert from 'node:assert/strict';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { directoryIdentity } from '../../src/baseline/baseline-git.ts';
import { processIdentity, processOwnerState } from '../../src/storage/process-identity.ts';
import { rootIdentity, type Step, type ToolResult } from '../p0-driver.ts';
import { board, dispatch, group, native, object, ok, payload, rows, run, savedBoard, string, unchangedGit, wait, workspaceProvider,
  type Scripts } from '../p1-live-driver.ts';
import { checkout, inside, requireOutside, sha256, type InstalledPackage, type PackageProof } from '../team-acceptance-install.ts';
import { fileHandoff, reportHandoff } from '../team-installed-scenario.ts';
import { prepareFanoutWork, type FanoutManifest, type FanoutPhase } from './vfs-install-work.ts';
import type { VfsCaseContext } from './vfs-evidence.ts';
import { fanoutGate } from './vfs-fanout-gate.ts';
import { stateDb } from './git-baseline-storage.ts';
import { assertReserve, externalStorage, installedStorage, manifestTotals, matchingManifest, quiescent, verifyFanoutBudget, volume,
  type FanoutIdleBudget, type ManifestTotals } from './vfs-fanout-resources.ts';
import { duringSampling, observe, processMeter, type ProcessOwner, type ProcessSample, type SystemCacheSample } from './vfs-measure.ts';
import { bash, joinNativeTasks, mainScript, markedJson, team, VfsOmp, wireRead, wireWrite } from './vfs-omp.ts';
import type { ProviderObservation } from './vfs-omp-observe.ts';
import { sources } from './vfs-tools-sources.ts';

const main = 'VfsMain';
const heldPath = 'src/vfs-delivery.txt'; // Supported by the installed fixture's read-only native observer.
const original = 'Original bytes retained by the open mainline reader.\n';
const merged = 'New bytes installed by the first committed fanout group.\n';
const id = (index: number) => String(index).padStart(2, '0');
const branch = (index: number) => `Fanout${id(index)}Branch`;
const installer = (index: number) => `FanoutInstall${id(index)}Expert`;
const tooler = (index: number) => `FanoutTools${id(index)}Expert`;
const resultPath = (index: number) => `src/fanout-result-${id(index)}.txt`;
const resultBody = (index: number) => `Independent mounted contribution from ${branch(index)}.\n`;
const submitLabel = (index: number) => `fanout-submit-${id(index)}`;
const expectedBackend = { win32: 'winfsp', linux: 'fuse3', darwin: 'macfuse' } as const;

type FileBody = { bytes: number; sha256: string };
type Inventory = ManifestTotals & { groups: (FanoutManifest & { index: number; shared: FileBody; own: FileBody; ownSlot: FileBody })[] };
type ObservedProcesses = { provider: ProcessSample | null; host: ProcessSample | null; systemCache: SystemCacheSample | null };
type ActiveResources = { atMs: number; process: ObservedProcesses; allocatedPeak: number; poolBytes: number; poolHighWater: number };
type GitProtection = { id: string; goal_id: string; root_identity: string; common_dir: string; common_identity: string;
  object_format: string; oid: string; phase: string };
const coordinatorRequestLimit = 96;

function absent(path: string) {
  assert.equal(lstatSync(path, { throwIfNoEntry: false }), undefined, `Unexpected path ${path}`);
}

function fileIdentity(path: string) {
  const file = lstatSync(path, { bigint: true });
  assert(file.isFile(), `Not an installed regular file: ${path}`);
  return { volume: String(file.dev), inode: String(file.ino), bytes: String(file.size), modifiedNs: String(file.mtimeNs) };
}

function queuedCompletion(result: ToolResult) {
  return result.error === true &&
    /^Skipped due to a queued (?:aside message|background completion \(job or supervised process\))\./.test(result.text);
}

function* terminalBash(step: Step, runDeadline: number) {
  const started = performance.now();
  const initial = yield* native(step);
  const admission = /^\[backgrounded as ([\w.-]+)(?: \([^)]+\))?, (?:deadline (\d+)s total|no deadline); result arrives as follow-up; never poll\]\r?$/m.exec(initial);
  if (!admission) return { text: initial, nativeJob: null };
  const job = admission[1]!, effectiveSeconds = Number(admission[2]);
  const requestedSeconds = step.args.timeout;
  assert(typeof requestedSeconds === 'number' && effectiveSeconds > 0 && effectiveSeconds <= requestedSeconds,
    `${step.label}: no bounded deadline for the promoted Bash job ${job}`);
  const deadline = Math.min(runDeadline, started + effectiveSeconds * 1000 + 5000);
  for (let turn = 1; performance.now() < deadline; turn++) {
    // A wait can be interrupted by delivery or return for another job. Only
    // this actor's exact proc record can attest termination and final stdout.
    const wake: ToolResult = yield wait(`${step.label}-wait-${turn}`);
    if (!queuedCompletion(wake)) ok(wake);
    const snapshot: ToolResult = yield wireRead(`proc://${job}`, `${step.label}-terminal-${turn}`);
    if (queuedCompletion(snapshot)) continue;
    const text = ok(snapshot);
    const status = /^([\w.-]+) \[bash\] — ([\w-]+) — /m.exec(text);
    assert(status && status[1] === job, `${step.label}: proc did not return the exact promoted Bash job ${job}: ${text}`);
    if (status[2] === 'running' || status[2] === 'queued') continue;
    assert.equal(status[2], 'completed', `${step.label}: promoted Bash job failed: ${text}`);
    assert(performance.now() <= deadline, `${step.label}: promoted Bash completed outside its bounded observation window`);
    return { text, nativeJob: job };
  }
  throw Error(`${step.label}: no terminal output for promoted Bash job ${job} before the deadline`);
}

async function readHeld(fd: FileHandle) {
  const buffer = Buffer.alloc(256);
  const { bytesRead } = await fd.read(buffer, 0, buffer.length, 0);
  assert(bytesRead < buffer.length, 'Held-reader input exceeded the bounded probe');
  assert.equal((await fd.stat()).size, bytesRead);
  const data = buffer.subarray(0, bytesRead);
  return { bytes: data.toString('utf8'), sha256: sha256(data) };
}

async function installedRun(ctx: VfsCaseContext, install: InstalledPackage, proof: PackageProof, size: 1 | 10) {
  const label = size === 1 ? 'control' : 'fanout';
  const record = (stage: string, value: unknown) => ctx.record(`${label}-${stage}`, value);
  const h = new VfsOmp(ctx.out, install, `T-A19-${label}`, true);
  const f = h.fixture;
  const evidence = relative(ctx.out, h.evidence.dir);
  const indexes = Array.from({ length: size }, (_, index) => index);
  const failures: unknown[] = [];
  let owner: ProcessOwner | undefined;
  let mountRoot: string | undefined;
  let reader: FileHandle | undefined;
  try {
    record('trace', { evidence, fixture: f.dir, packageSha256: proof.archiveSha256, branchCount: size });
    return await exercise();
  } catch (error) {
    failures.push(error);
    throw error;
  } finally {
    try { await reader?.close(); } catch (error) { failures.push(error); }
    try {
      await h.dispose();
      const stopped = owner ? await observe('Installed provider did not stop after fixture disposal', () =>
        processOwnerState(owner!.pid, owner!.identity) === 'stopped' ? 'stopped' : undefined, 8000) : null;
      assert(!mountRoot || !lstatSync(mountRoot, { throwIfNoEntry: false }), 'Disposed provider mount is still present');
      absent(f.dir);
      record('unloaded', { owner: owner ?? null, mountRoot: mountRoot ?? null, stopped, ownedFixtureAbsent: true });
    } catch (error) { failures.push(error); }
    h.evidence.saveStatus(failures.length ? 'failed' : 'passed', failures.length ? failures.map(String).join('; ') : undefined);
    if (failures.length) throw new AggregateError(failures, `T-A19 ${label} failed; see ${evidence}: ${failures.map(String).join('; ')}`);
  }

  async function exercise() {
    record('volume', assertReserve(f.dir));
    const work = await prepareFanoutWork(h);
    record('physical-oracle', { input: work.evidence, expected: indexes.map(index => ({ index, ...work.expected(index) })) });
    h.seed({ 'vfs-probe.cjs': sources['vfs-probe.cjs']!, [heldPath]: original });
    h.commitSeed();
    const gitBefore = f.gitState('before installed fanout');
    const originalHead = string(gitBefore.head);
    assert.match(string(gitBefore.ref), /^refs\/heads\//);
    assert.equal(gitBefore.refs, `${originalHead} ${gitBefore.ref}`, 'The disposable fixture must start with its sole user branch');
    const commonDir = f.git('rev-parse', '--path-format=absolute', '--git-common-dir').trim();
    const rootId = directoryIdentity(f.cwd), commonId = directoryIdentity(commonDir);
    const objectFormat = f.git('rev-parse', '--show-object-format').trim();
    const privateRoot = work.privateRoots[0]!;
    assert.deepEqual(work.privateRoots, ['tools/vfs-fanout/node_modules']);
    const goCaches = [f.env.GOCACHE!, f.env.GOPATH!, f.env.GOMODCACHE!];
    const npmCaches = indexes.map(index => work.cachePath(index, 'initial'));
    const reinstallCache = size === 10 ? work.cachePath(0, 'reinstall') : undefined;
    const cachePaths = [...goCaches, ...npmCaches, ...(reinstallCache ? [reinstallCache] : [])];
    assert.equal(new Set(cachePaths).size, cachePaths.length);
    assert(cachePaths.every(path => inside(f.dir, path) && !inside(f.cwd, path)));
    const routes = new Map<string, string>();
    const tools = new Map<number, { beganMs: number; endedMs: number; calls: { name: string; id: string; label?: string }[] }>();
    const installations = new Map<string, string>();
    const removals = new Set<number>();
    const retire = new Set<number>();
    const submit = new Set<number>();
    let mayReinstall = false;
    let baseline: ProviderObservation;
    let idleBudget: FanoutIdleBudget;
    let capturedPin: GitProtection | undefined;
    let coordinatorCwd: string;
    let finalInventory: Inventory | undefined;
    const mergeEvidence: unknown[] = [];
    using meter = processMeter();
    const gate = fanoutGate(event => {
      h.evidence.note('verified-npm-lifecycle-arrival', event);
      h.driver.signal();
    }, cause => h.driver.fail(cause));
    const activeSamples: ActiveResources[] = [];
    const samplingDone = Promise.withResolvers<void>();
    let activeSampling: Promise<void> | undefined;
    const scripts: Scripts = {
      Main: () => mainScript(h),
      [team]: coordinator,
    };
    for (const index of indexes) {
      scripts[installer(index)] = () => installActor(index);
      scripts[tooler(index)] = () => toolsActor(index);
    }
    try {
      // Up to 43 ordinary coordinator tool requests, plus bounded heartbeat reads
      // and delivery interruptions. All other actors keep the normal limit.
      await h.run(scripts, 240_000, driver => { driver.maxModelRequests = { [team]: coordinatorRequestLimit }; });
    } finally {
      samplingDone.resolve();
      try { await activeSampling; }
      finally {
        await gate.stop();
        record('active-resource-samples', activeSamples);
      }
    }
    assert(capturedPin, 'Installed team ended without verifying the accepted baseline pin');
    const finalPin = acceptedPin();
    assert.deepEqual(finalPin, capturedPin, 'The pinned baseline changed after mounted submissions');
    const namespace = sha256(JSON.stringify([rootId, commonId, finalPin.goal_id]));
    const ref = `refs/omp-conductor/baselines/${namespace}/${finalPin.id}`;
    const expectedRefLine = `${originalHead} ${ref}`;
    // Include %(symref) to distinguish an immutable direct ref from an alias
    // at the same object. All other refs are compared by unchangedGit.
    assert.equal(f.git('for-each-ref', '--format=%(objectname) %(refname) %(symref)', ref).trim(), expectedRefLine);
    const gitAfter = unchangedGit(f, 'after mounted submissions and cleanup', { ...gitBefore,
      refs: `${gitBefore.refs}\n${expectedRefLine}` });
    assert.equal(gitAfter.unstaged, gitBefore.unstaged);
    record('git-isolation', { retained: finalPin, exactRef: ref, head: gitAfter.head, userRef: gitAfter.ref,
      refs: gitAfter.refs, indexBytes: gitAfter.indexBytes });
    for (const index of indexes) absent(join(f.cwd, resultPath(index)));
    for (const path of work.privateRoots) absent(join(f.cwd, path));
    assert.equal(readFileSync(join(f.cwd, heldPath), 'utf8'), original);
    assert(finalInventory, 'Installed team ended without comparing the stable inventory');
    const poolDirectories = [join(f.dir, 'tmp'), join(f.dir, 'AppData', 'Local', 'Temp')];
    const namedPools = poolDirectories.flatMap(path => lstatSync(path, { throwIfNoEntry: false })
      ? readdirSync(path).filter(name => name.startsWith('.omp-vfs-pool-')).map(name => join(path, name))
      : []);
    assert.deepEqual(namedPools, [], 'A native temporary pool remained named after installed RPC exit');
    record('after-installed-run', { storage: storage(), poolDirectories, namedPools, stage: 'RPC returned; disposable fixture still exists' });
    return { evidence, inventory: finalInventory, inputs: work.evidence, merges: mergeEvidence.length };

    function acceptedPin() {
      const workspace = object(savedBoard(f).workspace);
      using db = stateDb(f.cwd);
      const rows = db.query<GitProtection, []>(`SELECT id,goal_id,root_identity,common_dir,common_identity,object_format,oid,phase
        FROM workspace_git_protections`).all();
      assert.equal(rows.length, 1, 'Unexpected baseline protection records in the disposable fixture');
      const [pin] = rows;
      assert(pin);
      assert.match(pin.id, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
      assert.deepEqual([pin.id, pin.goal_id, pin.phase, pin.oid, pin.root_identity, pin.common_identity, pin.object_format],
        [workspace.gitProtection, workspace.goalId, 'accepted', originalHead, rootId, commonId, objectFormat],
        'The protected ref does not belong to the accepted fixture baseline');
      assert.equal(relative(commonDir, pin.common_dir), '');
      return pin;
    }

    function storage() {
      return installedStorage(f.cwd, cachePaths);
    }

    function assertAbsentInMain() {
      for (const root of work.privateRoots) for (const dir of [coordinatorCwd, f.cwd]) absent(join(dir, root));
    }

    function* verifyRoute(actor: string, index: number) {
      const result = markedJson(yield* native(bash('node vfs-probe.cjs identity', `${actor}-directory`)), 'VFS_ROOT ');
      const cwd = string(result.cwd);
      const groupId = branch(index);
      const executions = rows(savedBoard(f).executions);
      const execution = executions.find(row => row.name === actor);
      assert(execution, `Native task ${actor} is missing from persisted executions: ${executions.map(row => row.name).join(', ')}`);
      assert.equal(execution.groupId, groupId);
      const active = object(execution.active);
      assert.equal(active.member, `${team}.${actor}`);
      const provider = workspaceProvider(f, `${actor}-mount`);
      const root = object(provider.views[groupId]);
      assert.equal(active.rootIdentity, root.rootIdentity);
      assert.equal(active.generation, root.generation);
      assert.equal(active.runEpoch, provider.epoch);
      assert.equal(provider.instance, baseline.status.instance);
      assert.equal(relative(string(root.cwd), cwd), '');
      assert.notEqual(relative(f.cwd, cwd), '');
      assert(inside(provider.mountRoot, cwd));
      assert(string(root.rootIdentity).startsWith(`${provider.instance}:`));
      const actual = rootIdentity(cwd);
      assert.deepEqual([result.dev, result.ino], [actual.volume, actual.inode]);
      assert(Number.isSafeInteger(result.pid) && Number(result.pid) > 0);
      assert(!routes.has(actor));
      routes.set(actor, cwd);
      h.evidence.note('verified-fanout-route', { actor, groupId, attemptId: active.attemptId, actual, nativeRoot: root,
        executionId: execution.id, routeProbePid: result.pid });
      return cwd;
    }

    // The fixed-input HTTP server has a 32-second idle timeout. For slower
    // parallel starts, keep proving native access while awaiting real progress.
    async function* barrier<T>(name: string, check: () => T | undefined, timeout = 85_000) {
      const deadline = Math.min(h.runDeadline, performance.now() + timeout);
      for (let poll = 1; performance.now() < deadline; poll++) {
        const slice = `${name} (slice ${poll})`;
        try { return await h.driver.until(slice, check, Math.min(12_000, deadline - performance.now())); }
        catch (error) {
          if (h.driver.failure || !(error instanceof Error) || error.message !== `Required barrier not reached: ${slice}`) throw error;
        }
        assert.match(yield* native(wireRead('vfs-probe.cjs', `${name}-mounted-access-${poll}`)), /VFS_ROOT/);
      }
      throw Error(`Installed fanout barrier not reached: ${name}`);
    }

    function* installOnce(index: number, phase: FanoutPhase, cwd: string) {
      gate.expect(index, phase, cwd);
      const startedMs = performance.now();
      const result = yield* terminalBash(work.install(index, phase, gate.url), h.runDeadline);
      const endedMs = performance.now();
      const proof = work.verifyInstall(result.text, cwd, index, phase);
      const held = gate.get(index, phase);
      assert(held && held.releasedMs !== undefined, 'npm completed without its actual lifecycle barrier');
      assert.deepEqual([proof.npmPid, proof.lifecyclePid, proof.npmExit], [held.npm.pid, held.lifecycle.pid, 0]);
      assert(startedMs <= held.enteredMs && held.enteredMs < held.releasedMs && held.releasedMs <= endedMs);
      assert.equal(processOwnerState(held.npm.pid, held.npm.identity), 'stopped');
      assert.equal(processOwnerState(held.lifecycle.pid, held.lifecycle.identity), 'stopped');
      assert.equal(relative(work.cachePath(index, phase), proof.cache), '');
      assert(inside(f.dir, proof.cache) && !inside(f.cwd, proof.cache) && !inside(cwd, proof.cache));
      for (const other of installations.values()) {
        assert(!inside(other, proof.cache) && !inside(proof.cache, other), 'Two npm attempts share an external cache');
      }
      const receipt = { ...proof, nativeJob: result.nativeJob, startedMs, endedMs, elapsedMs: endedMs - startedMs, lifecycle: held };
      installations.set(`${index}:${phase}`, proof.cache);
      record(`${phase}-${id(index)}`, receipt);
      h.driver.signal();
    }

    async function* installActor(index: number) {
      const cwd = yield* verifyRoute(installer(index), index);
      assertAbsentInMain();
      absent(join(cwd, privateRoot));
      yield* installOnce(index, 'initial', cwd);
      if (size === 10 && index === 0) {
        yield* barrier('allow-reinstall', () => mayReinstall || undefined);
        yield* installOnce(index, 'reinstall', cwd);
      }
      yield* barrier(`allow-release-${id(index)}`, () => retire.has(index) || undefined);
      const removed = markedJson(yield* native(work.release(index)), 'VFS_FANOUT_RELEASE ');
      assert.equal(removed.index, index);
      assert.equal(relative(cwd, string(removed.cwd)), '');
      assert.equal(removed.removed, privateRoot);
      for (const root of work.privateRoots) absent(join(cwd, root));
      record(`release-${id(index)}`, removed);
      removals.add(index);
      h.driver.signal();
      const report = yield* run(reportHandoff(`fanout-installed-${id(index)}`, 'Independent offline npm installation and private resource release verified.'));
      assert.equal(report.state, 'succeeded');
    }

    async function* toolsActor(index: number) {
      const cwd = yield* verifyRoute(tooler(index), index);
      yield* barrier(`installers-ready-${id(index)}`, () => indexes.every(i => gate.get(i, 'initial')) || undefined);
      assert.equal(relative(cwd, routes.get(installer(index))!), '', 'Same-group installer and tools used different roots');
      gate.active(indexes, 'initial');
      const beganMs = performance.now();
      yield* work.tools(index, cwd);
      const endedMs = performance.now();
      gate.active(indexes, 'initial');
      const calls = [...h.driver.results.values()]
        .filter(result => result.actor === tooler(index) && result.label?.startsWith(`fanout-${index}-`))
        .map(({ name, label, id }) => ({ name, label, id }));
      for (const nativeName of ['grep', 'edit', 'lsp', 'bash']) assert(calls.some(call => call.name === nativeName));
      tools.set(index, { beganMs, endedMs, calls });
      h.driver.signal();
      yield* native(wireWrite(resultPath(index), resultBody(index), `fanout-track-${id(index)}`));
      if (index === 0) yield* native(wireWrite(heldPath, merged, 'fanout-track-reader-replacement'));
      yield* barrier(`allow-submit-${id(index)}`, () => submit.has(index) || undefined);
      const selected = index === 0 ? [resultPath(index), heldPath].sort() : [resultPath(index)];
      const receipt = yield* run(fileHandoff(submitLabel(index), 'submit', selected));
      assert.equal(receipt.state, 'succeeded');
      assert.equal(receipt.disposition, 'merged');
      assert.deepEqual((receipt.paths as string[]).slice().sort(), selected);
    }

    async function inventory(): Promise<Inventory> {
      const groups = [];
      for (const index of indexes) {
        const cwd = routes.get(installer(index))!;
        const actual = await work.manifest(cwd, index);
        assert.deepEqual(actual, work.expected(index), 'Mounted dependency and artifacts differ from the independent physical oracle');
        const measured = manifestTotals([{ index, files: actual.files }]);
        assert.deepEqual([actual.logicalBytes, actual.uniqueBytes], [measured.logicalBytes, measured.uniqueBytes]);
        const named = (path: string) => {
          const row = actual.files.find(file => file.path === path);
          assert(row, `No mounted digest for ${branch(index)}/${path}`);
          return { bytes: row.bytes, sha256: row.sha256 };
        };
        const shared = named(work.dependencyPath), otherPath = named(work.duplicatePath);
        assert.deepEqual(otherPath, shared, 'Different mounted paths did not contain the same dependency bytes');
        const own = named(work.artifactPath), ownSlot = named(work.slotPath(index));
        for (const other of indexes) if (other !== index) absent(join(cwd, work.slotPath(other)));
        for (const other of indexes) if (other !== index) absent(join(cwd, resultPath(other)));
        groups.push({ index, ...actual, shared, own, ownSlot });
      }
      assert.equal(new Set(groups.map(group => group.shared.sha256)).size, 1);
      assert.equal(new Set(groups.map(group => group.own.sha256)).size, size, 'Same-named private output was shared across groups');
      assert.equal(new Set(groups.map(group => group.ownSlot.sha256)).size, size, 'Group-specific paths had mixed bytes');
      return { groups, ...manifestTotals(groups) };
    }

    function processSample(sample: ProviderObservation, details: boolean): ObservedProcesses {
      assert(owner);
      const provider = meter.sample(sample.status.pid, { identity: owner.identity, details });
      const host = meter.sample(sample.observerPid, { details });
      for (const item of [provider, host]) assert(item && (item.rssBytes ?? item.physicalFootprintBytes ?? 0) > 0,
        'No process RSS (or macOS physical footprint) observation for a live installed process');
      return { provider, host, systemCache: details ? meter.systemCache() : null };
    }

    async function settle(stage: string, expected: Inventory) {
      let last: ProviderObservation | undefined;
      let nextCheck = 0;
      const actual = await observe(`${stage} did not reconcile with independent file manifests`, async () => {
        if (performance.now() < nextCheck) return;
        last = await h.observe(`${stage}-accounting`);
        nextCheck = performance.now() + 200;
        verifyFanoutBudget(last, baseline);
        if (quiescent(last, idleBudget) && matchingManifest(last.stats, baseline.stats, expected)) return last;
      }, 15_000).catch(cause => {
        record(`${stage}-last-sample`, { sample: last ?? null, expected, idleBudget });
        throw cause;
      });
      const retained = storage();
      record(stage, { actual, expected, idleBudget, storage: retained, process: processSample(actual, true) });
      assert.equal(actual.stats.temporaryFileBytes, actual.stats.temporaryUsedBytes + actual.stats.temporaryFreeBytes);
      const privateDigests = new Set((finalInventory ?? expected).bodies.map(body => body.sha256));
      assert(retained.catalogBodies.every(body => !privateDigests.has(body.digest)), 'Ignored dependency or output entered persistent CAS');
      return actual;
    }

    async function* coordinator() {
      coordinatorCwd = string((yield* h.route(team)).cwd);
      baseline = await h.observe('fanout-before-fork');
      const backend = expectedBackend[process.platform as keyof typeof expectedBackend];
      owner = { pid: baseline.status.pid, identity: processIdentity(baseline.status.pid) };
      mountRoot = baseline.status.mountRoot;
      const workspace = object(savedBoard(f).workspace);
      const { current } = baseline.stats.budget;
      idleBudget = { gitGrantPinnedBytes: current.byClass.reclaimable.pinnedBytes, controlCompletionBytes: current.completionBytes };
      record('baseline', { baseline, idleBudget, owner, process: processSample(baseline, true), storage: storage(), volume: volume(coordinatorCwd),
        mainHead: workspace.head, gitProtection: workspace.gitProtection ?? null });
      assert(backend && baseline.status.backend === backend);
      assert.equal(baseline.status.views[main]?.cwd, coordinatorCwd);
      verifyFanoutBudget(baseline, baseline);
      assert(inside(f.dir, mountRoot) && !inside(f.cwd, mountRoot), 'Provider mounted outside its owned fixture');
      capturedPin = acceptedPin();
      record('accepted-git-pin', capturedPin);
      assert(idleBudget.gitGrantPinnedBytes > 0, 'The mounted Git baseline has no recorded grant pin');
      assert(quiescent(baseline, idleBudget), 'Starting provider has transient work beyond its Git grant and control frames');
      assert(matchingManifest(baseline.stats, baseline.stats, manifestTotals([])));
      assert.deepEqual([baseline.stats.privatePayloadBytes, baseline.stats.dedupUniqueBodies, baseline.stats.temporaryUsedBytes], [0, 0, 0]);
      assertAbsentInMain();
      for (const index of indexes) {
        const name = branch(index);
        const memberNames = [installer(index), tooler(index)];
        const created = yield* run(group(name, { memberNames }));
        assert.equal(created.state, 'accepted');
        assert.deepEqual([object(created.group).groupId, object(created.group).memberNames], [name, memberNames],
          'Native group creation changed the fixture’s canonical IDs');
      }
      const actors = indexes.flatMap(index => [installer(index), tooler(index)]);
      const spawned = yield* native(dispatch(`start-${label}-native-experts`, actors.map(actor => ({ actor, name: actor }))));
      yield* barrier('all-npm-lifecycles-in-overlap', () => indexes.every(index => gate.get(index, 'initial')) || undefined);
      const held = gate.active(indexes, 'initial');
      const npmProcesses = held.map(({ npm, lifecycle }) => ({ npm: meter.sample(npm.pid, { identity: npm.identity }),
        lifecycle: meter.sample(lifecycle.pid, { identity: lifecycle.identity }) }));
      assert(npmProcesses.every(pair => [pair.npm, pair.lifecycle].every(item => item && (item.rssBytes ?? item.physicalFootprintBytes ?? 0) > 0)));
      const overlapStart = await h.observe('all-npm-lifecycles-held');
      verifyFanoutBudget(overlapStart, baseline);
      const activeCaches = externalStorage(npmCaches);
      assert(activeCaches.every(cache => cache.present && cache.bytes > 0), 'Independent npm installs did not populate their external caches');
      const rooted = indexes.map(index => {
        const group = overlapStart.status.views[branch(index)];
        assert(group && relative(group.cwd, routes.get(installer(index))!) === '');
        return group;
      });
      assert.equal(new Set(rooted.map(view => view.rootIdentity)).size, size);
      assert.equal(new Set(rooted.map(view => view.cwd)).size, size);
      activeSampling = duringSampling(() => samplingDone.promise, async () => {
        const point = await h.observe('in-flight-npm-and-tools');
        const allocatedPeak = verifyFanoutBudget(point, baseline);
        activeSamples.push({ atMs: performance.now(), process: processSample(point, false), allocatedPeak,
          poolBytes: point.stats.temporaryUsedBytes, poolHighWater: point.stats.temporaryFileHighWaterBytes });
      }, 1000);
      try {
        yield* barrier('all-native-tool-suites-finished-while-npm-held', () => tools.size === size || undefined);
      } finally {
        samplingDone.resolve();
        await activeSampling;
      }
      const overlapEnd = await h.observe('all-tool-suites-finished-with-npm-held');
      verifyFanoutBudget(overlapEnd, baseline);
      gate.active(indexes, 'initial');
      gate.release(indexes, 'initial');
      const commonStart = Math.max(...held.map(row => row.enteredMs));
      const commonEnd = Math.min(...held.map(row => row.releasedMs!));
      assert(commonEnd > commonStart);
      for (const index of indexes) {
        const interval = tools.get(index)!;
        assert(commonStart <= interval.beganMs && interval.beganMs < interval.endedMs && interval.endedMs <= commonEnd);
      }
      record('overlap', { commonStart, commonEnd, held, tools: [...tools.entries()], roots: rooted,
        boundary: 'All actual npm ci processes stayed in their postinstall lifecycle after dependency unpack and could not exit during the native tool suites.',
        npmProcesses, activeCaches, start: overlapStart, end: overlapEnd, process: processSample(overlapEnd, true) });
      yield* barrier('initial-installs-finished', () => installations.size === size || undefined);
      const beforeInventory = await inventory();
      const stable = await settle('stable', beforeInventory);
      assert(BigInt(stable.stats.dedupMatchedBytes) - BigInt(baseline.stats.dedupMatchedBytes) >=
        BigInt(beforeInventory.logicalBytes - beforeInventory.uniqueBytes), 'Provider did not actually adopt duplicate bodies');
      assertAbsentInMain();

      finalInventory = beforeInventory;
      if (size === 10) {
        const originalPeer = routes.get(installer(1))!;
        const path = join(originalPeer, work.dependencyPath);
        const peerBefore = fileIdentity(path);
        const peerManifest = await work.manifest(originalPeer, 1);
        mayReinstall = true;
        h.driver.signal();
        yield* barrier('npm-reinstall-held', () => gate.get(0, 'reinstall'));
        const rebuilding = gate.active([0], 'reinstall');
        const affected = routes.get(installer(0))!;
        absent(join(affected, work.artifactPath));
        absent(join(affected, work.slotPath(0)));
        assert.deepEqual(fileIdentity(path), peerBefore, 'Reinstall replaced another group’s dependency identity');
        assert.deepEqual(await work.manifest(originalPeer, 1), peerManifest, 'Reinstall changed another group’s dependency or outputs');
        const reinstallPoint = await h.observe('actual-npm-reinstall-held');
        verifyFanoutBudget(reinstallPoint, baseline);
        const [activeReinstallCache] = externalStorage([work.cachePath(0, 'reinstall')]);
        assert(activeReinstallCache && activeReinstallCache.present && activeReinstallCache.bytes > 0);
        record('reinstall-in-flight', { rebuilding, peerBefore, peerManifest, reinstallPoint, activeReinstallCache,
          process: processSample(reinstallPoint, true) });
        gate.release([0], 'reinstall');
        yield* barrier('real-npm-reinstall-finished', () => installations.has('0:reinstall') || undefined);
        finalInventory = await inventory();
        assert.deepEqual(finalInventory, beforeInventory, 'Actual reinstall did not restore the same private branch contents');
        await settle('reinstall-stable', finalInventory);
      }

      reader = await open(join(coordinatorCwd, heldPath), 'r');
      const heldBefore = await h.observe('old-reader-before-main-switches', main, [heldPath]);
      assert(heldBefore.files?.[0]);
      const retained = await readHeld(reader);
      assert.equal(retained.bytes, original);
      let previousHead = string(object(savedBoard(f).workspace).head);
      try {
        // Serialize conflicting mainline ownership actions, but keep the old
        // descriptor open throughout both batches and observe each real switch.
        const batches = size === 1 ? [indexes] : [indexes.slice(0, 5), indexes.slice(5)];
        for (const [batch, members] of batches.entries()) {
          for (const index of members) {
            submit.add(index);
            h.driver.signal();
            const receipt = payload(yield* barrier(`await-submit-${id(index)}`, () => h.driver.get(submitLabel(index))));
            assert.equal(receipt.state, 'succeeded');
            assert.equal(receipt.disposition, 'merged');
            const head = string(object(receipt.push).head);
            assert.equal(string(object(savedBoard(f).workspace).head), head);
            assert.notEqual(head, previousHead, 'Batch receipt did not advance virtual mainline');
            assert((yield* native(wireRead(resultPath(index), `main-read-merged-${id(index)}`))).includes(resultBody(index).trim()));
            assert.equal(readFileSync(join(coordinatorCwd, heldPath), 'utf8'), merged);
            assert.deepEqual(await readHeld(reader), retained, 'Open reader did not retain its old mainline bytes');
            assertAbsentInMain();
            const point = await h.observe(`native-main-switch-${id(index)}`, main, [heldPath]);
            verifyFanoutBudget(point, baseline);
            assert(point.files?.[0]);
            const mainView = point.status.views[main];
            assert(mainView && relative(mainView.cwd, coordinatorCwd) === '');
            assert.notDeepEqual(point.files, heldBefore.files, 'The path did not switch to the new native mainline revision');
            const accumulated = [];
            for (const other of indexes) {
              assert.equal(point.status.views[branch(other)]?.rootIdentity, rooted[other]?.rootIdentity,
                'Mainline switch replaced an independent branch root');
              const otherCwd = routes.get(installer(other))!;
              assert.equal(readFileSync(join(otherCwd, heldPath), 'utf8'), other === 0 ? merged : original,
                'A mainline switch changed the same-named tracked file in an existing branch');
              if (other !== index) absent(join(otherCwd, resultPath(index)));
              const path = resultPath(other);
              if (other > index) absent(join(coordinatorCwd, path));
              else {
                const bytes = readFileSync(join(coordinatorCwd, path), 'utf8');
                assert.equal(bytes, resultBody(other), `${path}: merge ${index} lost or changed an accumulated contribution`);
                accumulated.push({ path, sha256: sha256(bytes) });
              }
            }
            mergeEvidence.push({ batch: batch + 1, index, previousHead, head, receipt, mainView, nativeFile: point.files[0],
              installedPath: resultPath(index), accumulated, reader: retained });
            previousHead = head;
          }
        }
        assert.deepEqual(await inventory(), finalInventory, 'Mainline switches changed private mounted bytes');
        const verified = yield* run(board('fanout-mainline-revisions', { action: 'inputs' }));
        assert.equal(verified.mainRev, previousHead);
        record('reader-and-batches', { heldBefore, reader: { pid: process.pid, fd: reader.fd, ...retained }, mergeEvidence,
          latestHead: previousHead, trackedMainlineBytes: merged });
      } finally {
        await reader.close();
        reader = undefined;
      }
      for (const index of indexes) retire.add(index);
      h.driver.signal();
      yield* barrier('all-private-npm-roots-removed', () => removals.size === size || undefined);
      const emptyManifest = { groups: [], ...manifestTotals([]) };
      const released = await settle('last-reference-released', emptyManifest);
      assert.equal(released.stats.temporaryUsedBytes, baseline.stats.temporaryUsedBytes);
      assert.equal(released.stats.dedupIndexBytes, baseline.stats.dedupIndexBytes);
      assert.equal(released.stats.temporaryLiveExtents, baseline.stats.temporaryLiveExtents);
      assertAbsentInMain();
      yield* joinNativeTasks(h, spawned, actors, 'join-fanout-native-experts');
    }
  }
}

export async function case19(ctx: VfsCaseContext): Promise<void> {
  assert(ctx.installation, 'T-A19 requires the verified installed launcher and archive');
  const { install, proof } = ctx.installation;
  assert.equal(install.launcher, proof.launcher);
  const temp = requireOutside(tmpdir(), [checkout, install.pkgDir]);
  ctx.record('disk-preflight', { temp: assertReserve(temp), evidence: assertReserve(ctx.out) });
  const control = await installedRun(ctx, install, proof, 1);
  const fanout = await installedRun(ctx, install, proof, 10);
  const one = control.inventory, ten = fanout.inventory;
  for (const input of ['archiveSha256', 'inputsSha256', 'lockSha256', 'payloadSha256'] as const) {
    assert.equal(control.inputs[input], fanout.inputs[input], `Control and fanout used different ${input}`);
  }
  assert.deepEqual(one.groups[0], ten.groups[0], 'Single-group control and concurrent group 00 used different inputs or outputs');
  assert(ten.logicalBytes > ten.uniqueBytes && ten.uniqueBytes > one.uniqueBytes);
  assert(ten.logicalBytes - ten.uniqueBytes > one.logicalBytes - one.uniqueBytes, 'No actual cross-branch stable sharing was observed');
  assert.deepEqual([control.merges, fanout.merges], [1, 10]);
  ctx.record('installed-tools-result', { caseId: 'T-A19', packageSha256: proof.archiveSha256, evidence: fanout.evidence,
    controlEvidence: control.evidence, controlInputs: control.inputs, fanoutInputs: fanout.inputs,
    measured: { control: { logicalBytes: one.logicalBytes, uniqueBytes: one.uniqueBytes }, fanout: {
      logicalBytes: ten.logicalBytes, uniqueBytes: ten.uniqueBytes, actualDuplicateBytes: ten.logicalBytes - ten.uniqueBytes,
      additionalPrivateBytes: ten.uniqueBytes - one.uniqueBytes } } });
}
