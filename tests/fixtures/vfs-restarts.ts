import assert from 'node:assert/strict';
import { Database } from 'bun:sqlite';
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, statfsSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { filename, target } from '../../bin/workspace-component.mjs';
import { processIdentity, processOwnerState } from '../../src/storage/process-identity.ts';
import type { WorkspaceReceipt, openWorkspaceStore } from '../../src/storage/workspace-store.ts';
import type { WorkspaceStats, WorkspaceStatus } from '../../src/workspace/workspace.ts';
import { LiveEvidence } from '../autonomous-team-evidence.ts';
import { liveRpc } from '../autonomous-team-rpc.ts';
import { json, type Json, type Step, type ToolResult } from '../p0-driver.ts';
import { assertFiles, board, dispatch, group, native, object, project, rows, run, savedBoard, string } from '../p1-live-driver.ts';
import { inside, sha256 } from '../team-acceptance-install.ts';
import { fileHandoff, reportHandoff } from '../team-installed-scenario.ts';
import type { VfsCaseContext } from './vfs-evidence.ts';
import { buildWindowsPoolProbe } from './vfs-fault.ts';
import { processMeter } from './vfs-measure.ts';
import { alpha, bash, joinNativeTasks, mainScript, markedJson, team, VfsOmp, wireRead, wireWrite, work } from './vfs-omp.ts';
import { assertStaleCutLease, restartScratchRoots, runBusyWriterCut, runRestartCut, type RestartCutEvidence } from './vfs-restart-cuts.ts';
import { observeRestartScratch, restartScratchPresent, type RestartScratchEvidence } from './vfs-restart-scratch.ts';
import { digestFile, writePatternFile } from './vfs-storage.ts';
import { sources } from './vfs-tools-sources.ts';

const MiB = 1024 * 1024;
const windowBytes = 256 * 1024;
const payloadBytes = 16 * MiB;
const seed = 0xf3367523;
const binary = 'restart-input.bin';
const mainDraft = 'restart-main.txt';
const groupDraft = 'restart-group.txt';
const cutPath = 'restart-cut.txt';
const mergePath = 'restart-merge.txt';
const explicitPath = 'restart-explicit.txt';
const explicitKey = 'restart-only-explicit-delivery';
const mergeKey = 'restart-interrupted-merge';
const modulePath = 'node_modules/restart-dep/index.cjs';
const dependency = 'node_modules/restart-dep/shared.bin';
const cutPressure = 'pressure/restart-cut.bin';
const moduleBody = 'module.exports = "T-A20 disposable dependency";\n';
const baseText = 'original committed input\n';
const mainDraftText = 'ordinary unselected mainline draft\n';
const groupDraftText = 'ordinary unselected expert draft\n';
const explicitText = 'only this path is explicitly delivered\n';
const mergedText = 'interrupted but durably installed merge\n';
const cuts = [
  { point: 'before-tail', bytes: 'unconfirmed draft must not be recovered\n' },
  { point: 'durable-before-confirmation', bytes: 'native durable draft before host confirmation\n' },
  { point: 'after-tail', bytes: 'independently host-confirmed draft\n' },
  { point: 'installed-before-receipt', bytes: mergedText },
] as const;

type Body = { bytes: number; digest: string };
type Pool = { owner: { pid: number; identity: string }; mountRoot: string; scratch: RestartScratchEvidence };
type Phase = { mount: WorkspaceStatus; git: Json };
type Binding = Json & { cwd: string; attemptId: string; generation: number; rootIdentity: string };
type Durable = { epoch: number; head: string; baseline: unknown; versions: unknown[];
  pushes: { group_id: string; op_key: string; result: string; accepted_range: string | null }[]; deliveries: unknown[]; deliverySteps: unknown[] };

// The oracle reads the unchanged physical seed and overlays expected extents
// only in its bounded buffer. Mounted reads and writes run through native OMP Bash.
const probe = String.raw`const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const [action, amount] = process.argv.slice(2);
const count = Number(amount);
const dependency = ${JSON.stringify(dependency)};
const modulePath = ${JSON.stringify(modulePath)};
const moduleBody = ${JSON.stringify(moduleBody)};
const file = action.startsWith('dependency') ? dependency : ${JSON.stringify(binary)};
const window = ${windowBytes};
const patchAt = n => n * window + 4096;
const patchByte = n => 0x71 + n;
const hash = createHash('sha256');
const buffer = Buffer.allocUnsafe(window);
function write(fd, bytes, at) { assert.equal(fs.writeSync(fd, bytes, 0, bytes.length, at), bytes.length); }
function read(fd, at, size) {
  let done = 0;
  while (done < size) {
    const got = fs.readSync(fd, buffer, done, size - done, at + done);
    assert(got > 0, 'unexpected EOF');
    done += got;
  }
}
if (action === 'dependency-remove') {
  fs.unlinkSync(dependency); fs.unlinkSync(modulePath); fs.rmdirSync('node_modules/restart-dep');
  assert(!fs.existsSync(dependency) && !fs.existsSync(modulePath));
  console.log('RESTART_PROBE ' + JSON.stringify({ action, cwd: fs.realpathSync('.') }));
  process.exit(0);
}
const writeDependency = action === 'dependency-write';
if (writeDependency) {
  assert(Number.isSafeInteger(count) && count > 0 && count % window === 0);
  fs.mkdirSync('node_modules/restart-dep', { recursive: true });
  fs.writeFileSync(modulePath, moduleBody, { flag: 'wx' });
}
assert(['oracle', 'digest', 'patch', 'dependency-write', 'dependency-read'].includes(action));
const fd = fs.openSync(file, writeDependency ? 'wx+' : action === 'patch' ? 'r+' : 'r');
let bytes;
try {
  if (action === 'patch') write(fd, Buffer.alloc(4096, patchByte(count)), patchAt(count));
  if (writeDependency) {
    let word = 0x647db239;
    for (let at = 0; at < count; at += window) {
      for (let i = 0; i < buffer.length; i += 4) {
        word ^= word << 13; word ^= word >>> 17; word ^= word << 5;
        buffer.writeUInt32LE(word >>> 0, i);
      }
      write(fd, buffer, at);
    }
  }
  bytes = fs.fstatSync(fd).size;
  if (action.startsWith('dependency')) assert.equal(bytes, count);
  else assert.equal(bytes, ${payloadBytes});
  for (let at = 0; at < bytes; at += window) {
    const size = Math.min(window, bytes - at);
    read(fd, at, size);
    if (action === 'oracle') for (let i = 1; i <= count; i++) {
      const start = patchAt(i) - at;
      if (start >= 0 && start < size) buffer.fill(patchByte(i), start, start + 4096);
    }
    hash.update(buffer.subarray(0, size));
  }
} finally { fs.closeSync(fd); }
console.log('RESTART_PROBE ' + JSON.stringify({ action, cwd: fs.realpathSync('.'), bytes, digest: hash.digest('hex'),
  loaded: action.startsWith('dependency') ? require('./' + modulePath) : null }));
`;

const control = (h: VfsOmp) => join(h.fixture.cwd, '.omp', 'conductor');
const stateDb = (h: VfsOmp) => new Database(join(control(h), 'state.db'), { readonly: true, strict: true });
const objectsDb = (h: VfsOmp) => new Database(join(control(h), 'objects.db'), { readonly: true, strict: true });
const current = (h: VfsOmp) => object(savedBoard(h.fixture).workspace);
const viewBody = ({ bytes, digest }: Json): Body => ({ bytes: Number(bytes), digest: string(digest) });

function groupRecord(h: VfsOmp, name: string) {
  return object(rows(savedBoard(h.fixture).groups).find(row => row.groupId === name));
}

function durable(h: VfsOmp, id: string): Durable {
  using db = stateDb(h);
  return db.transaction(() => {
    const record = db.query<{ workspace: string }, [string]>(`SELECT json_extract(snapshot,'$.board.workspace') AS workspace
      FROM goals WHERE json_extract(snapshot,'$.board.workspace.goalId')=?`).get(id);
    assert(record);
    const ws = json(record.workspace);
    const versions = db.query(`SELECT revision,parent,kind,seal FROM workspace_versions WHERE goal_id=? ORDER BY revision`).all(id);
    const pushes = db.query<{ group_id: string; op_key: string; result: string; accepted_range: string | null }, [string]>(
      `SELECT group_id,op_key,result,accepted_range FROM workspace_branch_operations WHERE goal_id=? AND kind='push' ORDER BY group_id,op_key`).all(id);
    const deliveries = db.query('SELECT op_key,id,state,payload FROM workspace_team_deliveries WHERE goal_id=? ORDER BY op_key').all(id);
    const deliverySteps = db.query('SELECT id,position,receipt FROM workspace_team_delivery_steps WHERE goal_id=? ORDER BY id,position').all(id);
    return { epoch: Number(ws.runEpoch), head: string(ws.head), baseline: ws.baselineId, versions, pushes, deliveries, deliverySteps };
  })();
}

function storedHandoff(h: VfsOmp, id: string, attemptId: string, key: string): WorkspaceReceipt {
  using db = stateDb(h);
  const row = db.query<{ payload: string }, [string, string, string]>(
    'SELECT payload FROM workspace_receipts WHERE goal_id=? AND attempt_id=? AND key=?').get(id, attemptId, key);
  assert(row, `No durable native handoff receipt for ${attemptId} / ${key}`);
  return JSON.parse(row.payload) as WorkspaceReceipt;
}

function diskUse(h: VfsOmp) {
  function sqlite(name: string) {
    const path = join(control(h), name);
    using db = new Database(path, { readonly: true, strict: true });
    const scalar = (pragma: string) => Number(db.query(`PRAGMA ${pragma}`).values()[0]![0]);
    const pages = scalar('page_count'), bytesPerPage = scalar('page_size'), reusable = scalar('freelist_count');
    return { usedPages: pages - reusable, reusablePages: reusable, bytesPerPage,
      fileBytes: lstatSync(path).size, walBytes: lstatSync(`${path}-wal`, { throwIfNoEntry: false })?.size ?? 0 };
  }
  const loose = { files: 0, apparentBytes: 0, allocatedBytes: process.platform === 'win32' ? null : 0 };
  const scan = (directory: string) => {
    if (!existsSync(directory)) return;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) scan(path);
      else {
        assert(entry.isFile(), `Unexpected catalog artifact ${path}`);
        const stat = lstatSync(path);
        loose.files++;
        loose.apparentBytes += stat.size;
        if (loose.allocatedBytes !== null) loose.allocatedBytes += stat.blocks * 512;
      }
    }
  };
  scan(join(control(h), 'objects'));
  const volume = statfsSync(h.fixture.dir, { bigint: true });
  return { state: sqlite('state.db'), catalog: sqlite('objects.db'), loose, volumeAvailableBytes: String(volume.bavail * volume.bsize) };
}

function recordDelta(h: VfsOmp, targetBody: Body) {
  using db = objectsDb(h);
  const result = db.query<{ digest: string; size: number; base_digest: string; rangeBytes: number; full: number }, [string]>(`
    SELECT digest,size,base_digest,length(ranges) AS rangeBytes,
      EXISTS(SELECT 1 FROM content_objects f WHERE f.digest=d.digest) AS full FROM content_deltas d WHERE digest=?`).get(targetBody.digest);
  assert(result, `Saved large version ${targetBody.digest} is missing its D1 descriptor`);
  assert.equal(result.size, targetBody.bytes);
  assert.equal(result.full, 0, 'A D1 target also has a redundant durable full body');
  assert(result.rangeBytes > 0 && result.rangeBytes < targetBody.bytes);
  return result;
}

function assertNotCataloged(h: VfsOmp, body: Body) {
  using db = objectsDb(h);
  for (const digest of [body.digest, sha256(moduleBody)]) {
    assert.equal(db.query('SELECT digest FROM content_objects WHERE digest=? UNION ALL SELECT digest FROM content_deltas WHERE digest=?')
      .get(digest, digest), null, 'A temporary dependency was admitted to durable content storage');
  }
}

function checkBudget(stats: WorkspaceStats) {
  assert(stats.budget.limitBytes > 0);
  assert(stats.budget.peak.usedBytes + stats.budget.peak.reservedBytes <= stats.budget.limitBytes);
  assert(stats.temporaryFileHighWaterBytes >= stats.temporaryFileBytes);
}

async function observeUntil(h: VfsOmp, label: string, predicate: (stats: WorkspaceStats) => boolean) {
  const deadline = performance.now() + 12_000;
  let last;
  do {
    last = await h.observe(label);
    checkBudget(last.stats);
    if (predicate(last.stats)) return last;
    await Bun.sleep(40);
  } while (performance.now() < deadline);
  assert.fail(`${label} did not settle; last native sample: ${JSON.stringify(last)}`);
}

function* mountedProbe(command: string, label: string, cwd: string) {
  const result = markedJson(yield* native(bash(`node restart-probe.cjs ${command}`, label, 65)), 'RESTART_PROBE ');
  assert.equal(relative(cwd, string(result.cwd)), '', `${label} ran outside the observed native task root`);
  return result;
}

function* readBinding(h: VfsOmp, actor: string, id: string): Generator<Step, Binding, ToolResult> {
  const result = markedJson(yield* native(bash('node vfs-probe.cjs identity', `${actor}-directory`)), 'VFS_ROOT ');
  const execution = object(rows(savedBoard(h.fixture).executions).find(row => row.name === actor && row.active));
  assert.equal(execution.groupId, id);
  const attempt = object(execution.active);
  const ws = current(h);
  const cwd = string(result.cwd), generation = Number(attempt.generation);
  assert.equal(attempt.runEpoch, ws.runEpoch);
  assert.equal(relative(string(attempt.cwd), cwd), '');
  assert.notEqual(relative(h.fixture.cwd, cwd), '');
  assert(Number(result.pid) > 0 && Number.isSafeInteger(generation) && generation > 0);
  return { ...result, cwd, attemptId: string(attempt.attemptId), generation, rootIdentity: string(attempt.rootIdentity) };
}

function gitBoundary(h: VfsOmp, label: string) {
  const { refs, ...git } = h.fixture.gitState(label);
  return { ...git, refs: refs?.split('\n').filter(line => !line.includes(' refs/omp-conductor/')) };
}

async function watchedPool(ctx: VfsCaseContext, h: VfsOmp, stage: string, mount: WorkspaceStatus, stats: WorkspaceStats,
  identity: string, scratchRoots: string[], gitRoot: string, windowsPoolHelper?: string): Promise<Pool> {
  const { pid, mountRoot } = mount;
  assert(inside(h.fixture.dir, mountRoot) && !inside(h.fixture.cwd, mountRoot));
  assert(stats.temporaryUsedBytes > 0 && stats.temporaryFileHighWaterBytes > 0 && stats.temporaryWriteBytes > 0 && stats.temporaryReadBytes > 0);
  const providerImage = join(h.fixture.packageRoot, 'native', 'workspace', 'dist', target, filename);
  const scratch = await observeRestartScratch(ctx, stage, mount, stats, identity, { scratchRoots, gitRoot, providerImage, windowsPoolHelper });
  const result = { owner: { pid, identity }, mountRoot, scratch };
  ctx.record(`${stage}-exact-pool`, { ...result, stats });
  return result;
}

function stopped(ctx: VfsCaseContext, h: VfsOmp, label: string, pool: Pool) {
  assert.equal(processOwnerState(pool.owner.pid, pool.owner.identity), 'stopped');
  assert.equal(lstatSync(pool.mountRoot, { throwIfNoEntry: false }), undefined, 'A retired provider mount is still present');
  assert.deepEqual(restartScratchPresent(pool.scratch), [], 'Observed provider scratch files survived unload');
  const leakedScratch = readdirSync(h.fixture.env.TMPDIR!).filter(name => /^\.omp-(?:vfs-pool|git)-/.test(name));
  assert.deepEqual(leakedScratch, [], 'The isolated scratch directory retained provider files');
  ctx.record(`${label}-stopped`, { ...pool, mountAbsent: true, exactScratchAbsent: true, leakedScratch, disk: diskUse(h) });
}

async function management(ctx: VfsCaseContext, h: VfsOmp, label: string, command: string, approve?: { digest: string; allow: boolean }) {
  const e = new LiveEvidence(ctx.out, label, h.evidence.launcher);
  const confirmations: { title: string; message: string }[] = [];
  await liveRpc(h.fixture, e, command, { deadline: 28_000, local: true, confirm(title, message) {
    assert(approve && confirmations.length === 0, 'Unexpected recovery confirmation');
    assert.equal(message.split('\n', 1)[0], approve.digest, 'Recovery approval is not bound to the observed digest');
    assert(message.includes(JSON.stringify(team)) && message.includes(JSON.stringify(work)), 'Recovery approval does not identify this disposable team/branch');
    confirmations.push({ title, message });
    return approve.allow;
  } });
  assert.equal(confirmations.length, approve ? 1 : 0);
  const notices = e.trace.flatMap(entry => entry.event === 'rpc-frame' && object(entry.frame).method === 'notify'
    ? [String(object(entry.frame).message)] : []);
  ctx.record(`${label}-command`, { command, confirmations, approved: approve?.allow, notices, trace: relative(ctx.out, e.dir) });
  return notices.join('\n');
}

async function recover(ctx: VfsCaseContext, h: VfsOmp, label: string, cut: RestartCutEvidence, id: string) {
  const dirty = cut.point === 'before-tail';
  const ws = current(h);
  const owners = await h.verifyStoppedOwners(ws);
  assert(owners.some(owner => owner.pid === cut.mount.pid));
  assert.equal(ws.runEpoch, cut.mount.epoch);
  const start = durable(h, id);
  const status = await management(ctx, h, `${label}-status`, `/reconcile status ${team}`);
  assert(status.includes(id) && status.includes(cut.groupId), 'Recovery status did not identify the stopped workspace');
  assert.deepEqual(durable(h, id), start, 'Read-only recovery status changed durable results');
  const outcome = await management(ctx, h, `${label}-recovery`, `/reconcile recover ${team}`);
  if (dirty) {
    assert.match(outcome, /UNCONFIRMED_TAIL|RECOVERY_REQUIRED/);
    assert.deepEqual(durable(h, id), start, 'Unproved recovery changed durable results');
    const digest = /\/reconcile discard ([a-f0-9]{64})\b/.exec(status)?.[1];
    assert(digest, 'The dirty native tail did not expose a scoped discard approval');
    const request = `/reconcile discard ${digest} ${team}`;
    const blocked = current(h);
    await management(ctx, h, `${label}-declined`, request, { digest, allow: false });
    assert.deepEqual(durable(h, id), start, 'A declined discard changed durable results');
    assert.deepEqual(current(h), blocked, 'A declined discard changed the stopped owner or epoch');
    assert.match(await management(ctx, h, `${label}-confirmed`, request, { digest, allow: true }), /恢复：rotated/);
    const rotated = durable(h, id);
    assert.match(await management(ctx, h, `${label}-obsolete-approval`, request), /Reconciliation:/);
    assert.deepEqual(durable(h, id), rotated, 'An obsolete approval mutated the new epoch');
  } else {
    assert.match(outcome, /恢复：rotated/);
  }
  const settled = durable(h, id);
  const next = current(h);
  assert(!next.coordinator && !next.provider && !next.recovery);
  assert.equal(settled.epoch, start.epoch + 1);
  assert.equal(settled.baseline, start.baseline);
  assert.deepEqual(settled.deliveries, start.deliveries);
  assert.deepEqual(settled.deliverySteps, start.deliverySteps);
  assert.equal(groupRecord(h, cut.groupId).checkpointId, dirty ? cut.before.checkpoint?.id : cut.atCut.tail.id);
  if (dirty) assert.equal(object(object(next.epochDiscards)[cut.groupId]).tail, cut.atCut.tail.fingerprint);
  await management(ctx, h, `${label}-repeated-recovery`, `/reconcile recover ${team}`);
  assert.deepEqual(durable(h, id), settled, 'Repeated recovery accepted a result more than once');
  ctx.record(`${label}-recovered`, { owners, before: start, after: settled });
  return { before: start, after: settled };
}

async function deliverOldResult(ctx: VfsCaseContext, h: VfsOmp, id: string, old: WorkspaceReceipt,
  mount: WorkspaceStatus, binding: Binding) {
  assert(old.result && old.state === 'succeeded' && old.goalId === id);
  assert.notEqual(old.rootIdentity, binding.rootIdentity);
  assert.notEqual(old.attemptId, binding.attemptId);
  assert(old.runEpoch < mount.epoch);
  assert.equal(mount.views[work]?.rootIdentity, binding.rootIdentity);
  const before = durable(h, id);
  const beforeReceipt = storedHandoff(h, id, old.attemptId, old.opKey);
  assert.deepEqual(beforeReceipt, old);
  // Load the lifetime guard from the verified installation supplied at runtime.
  const module = await import(pathToFileURL(join(h.fixture.packageRoot, 'src', 'storage', 'workspace-store.ts')).href) as { openWorkspaceStore: typeof openWorkspaceStore };
  const store = module.openWorkspaceStore(h.fixture.cwd, id);
  let rejection: unknown, applied = false;
  try {
    // Deliver the exact result and authorization from the original installed
    // OMP handoff to the same persistence seam used by the tool's late update.
    store.updateHandoff(old, old.payload, () => { applied = true; return { state: 'succeeded', result: old.result }; });
  } catch (error) { rejection = error; }
  finally { store.close(); }
  assert(!applied, 'The old installed attempt reached result persistence in the fresh root');
  assert(rejection instanceof Error);
  assert.equal(rejection.message, 'Workspace actor is not current.');
  assert.deepEqual(storedHandoff(h, id, old.attemptId, old.opKey), beforeReceipt);
  assert.deepEqual(durable(h, id), before);
  const observed = await h.observe('old-result-refusal-current-provider');
  const root = observed.status.views[work];
  assert(root);
  assert.deepEqual([observed.status.instance, observed.status.epoch, root.cwd, root.rootIdentity, root.generation],
    [mount.instance, mount.epoch, binding.cwd, binding.rootIdentity, binding.generation]);
  ctx.record('old-installed-result-refusal', { attemptId: old.attemptId, runEpoch: old.runEpoch, rootIdentity: old.rootIdentity,
    generation: old.mountGeneration, opKey: old.opKey, payloadDigest: old.payloadDigest, result: old.result,
    live: binding, liveInstance: mount.instance, error: rejection.message });
}

export async function case20(ctx: VfsCaseContext): Promise<void> {
  assert(ctx.caseId === 'T-A20' && ctx.installation);
  const { install, proof } = ctx.installation;
  const reserveBytes = 1024n * 1024n * 1024n;
  const preflight = statfsSync(tmpdir(), { bigint: true });
  assert(preflight.bavail * preflight.bsize >= reserveBytes, 'T-A20 requires at least 1 GiB of free disposable-volume capacity');
  ctx.record('restart-input', { payloadBytes, seed, reserveBytes: String(reserveBytes), availableBytes: String(preflight.bavail * preflight.bsize),
    cuts: cuts.map(({ point }) => point), provider: proof.component });
  const h = new VfsOmp(ctx.out, install, 'installed-restart-team');
  const f = h.fixture;
  let failure: unknown;
  try {
    using meter = processMeter();
    const gitRoot = realpathSync.native(f.env.TMPDIR!);
    const scratchRoots = await restartScratchRoots(ctx, 'installed-restart', gitRoot, f.env);
    assert(scratchRoots.length > 0, 'Did not identify the candidate temporary pool backing directories');
    const capacity = [...new Set([f.dir, ctx.out, gitRoot, ...scratchRoots])].map(path => {
      const stat = statfsSync(path, { bigint: true });
      const available = stat.bavail * stat.bsize;
      assert(available >= reserveBytes, `T-A20 installed fixture reserve unavailable at ${path}`);
      return { path, availableBytes: String(available) };
    });
    ctx.record('installed-restart-preflight', { capacity, poolCandidateRoots: scratchRoots, gitRoot, reserveBytes: String(reserveBytes) });
    h.seed({ '.gitignore': sources['.gitignore']!, 'vfs-probe.cjs': sources['vfs-probe.cjs']!, 'restart-probe.cjs': probe,
      [mainDraft]: baseText, [groupDraft]: baseText, [cutPath]: baseText, [mergePath]: baseText, [explicitPath]: baseText });
    const original = await writePatternFile(join(f.cwd, binary), payloadBytes, seed);
    h.commitSeed();
    const oracles = Array.from({ length: cuts.length + 2 }, (_, n) =>
      viewBody(markedJson(f.execute('node', ['restart-probe.cjs', 'oracle', String(n)]), 'RESTART_PROBE ')));
    assert.deepEqual(oracles[0], original);
    assert.equal(new Set(oracles.map(body => body.digest)).size, oracles.length);
    writeFileSync(join(f.cwd, 'user.txt'), 'synthetic user staged bytes\n');
    f.git('add', 'user.txt');
    writeFileSync(join(f.cwd, 'user.txt'), 'synthetic user unstaged bytes\n');
    writeFileSync(join(f.cwd, 'restart-untracked.txt'), 'synthetic user untracked bytes\n');
    const git = gitBoundary(h, 'initial protected Git state');
    let helper: string | undefined;
    if (process.platform === 'win32') {
      const tools = join(f.dir, 'pool-tools');
      mkdirSync(tools);
      helper = await buildWindowsPoolProbe(ctx, tools);
    }
    let id = '', expectedCutText = baseText, expectedMerge = baseText;
    let oldReceipt: WorkspaceReceipt | undefined;
    let soleDelivery: Json | undefined;
    let previous: Phase | undefined;
    let interrupted: RestartCutEvidence | undefined;
    let lastRecovered: Durable | undefined;
    const knownHeads = new Set<string>();
    const recovered: unknown[] = [];
    const seen = new Set<string>();
    const dependencyDigests = new Set<string>();
    const verifyReal = async (label: string) => {
      const actual = gitBoundary(h, label);
      // Exactly the original explicit delivery may change the unstaged text.
      const { unstaged: _initial, ...withoutDiff } = git;
      const { unstaged: _current, ...stillSame } = actual;
      assert.deepEqual(stillSame, withoutDiff, 'Real Git authority or user index changed');
      assert.deepEqual(f.git('-c', 'diff.autoRefreshIndex=false', 'diff', '--name-only').trim().split(/\r?\n/), [explicitPath, 'user.txt']);
      assertFiles(f, label, f.cwd, { [mainDraft]: baseText, [groupDraft]: baseText, [cutPath]: baseText, [mergePath]: baseText,
        [explicitPath]: explicitText, [dependency]: null, [modulePath]: null, [cutPressure]: null,
        'user.txt': 'synthetic user unstaged bytes\n', 'restart-untracked.txt': 'synthetic user untracked bytes\n' });
      assert.deepEqual(await digestFile(join(f.cwd, binary)), original);
      if (previous) assert.deepEqual(actual, previous.git, 'Real files changed during shut down or recovery');
      return actual;
    };
    for (let round = 0; round <= cuts.length; round++) {
      const stage = `round-${round + 1}`;
      const preparingInstall = round === cuts.length - 1;
      const final = round === cuts.length;
      const peerActor = `RestartPeer${round + 1}Expert`;
      const peerGroup = `RestartFork${round + 1}Branch`;
      const releaseFirst = Promise.withResolvers<void>();
      const releaseLast = Promise.withResolvers<void>();
      let sample: WorkspaceStatus | undefined, pooled: Pool | undefined;
      let pressureBytes = 0, sourceHead = '', mainHead = '';
      const arrived = (label: string) => h.driver.until(label, () => h.driver.get(label), Math.max(1, h.runDeadline - performance.now()));
      const endpoint = join(f.dir, 'read-only-observer-endpoint');
      if (existsSync(endpoint)) unlinkSync(endpoint); // previous installed owner already stopped
      try {
        await h.run({
          Main: () => mainScript(h, async function* () {
            await arrived(`${stage}-receipt-available`);
            const receipt = yield* run(board(`${stage}-main-real-receipt`, { action: 'delivery', teamName: team, key: explicitKey }));
            assert.deepEqual(receipt, soleDelivery);
            assert.match(yield* native(wireRead(explicitPath, `${stage}-main-real-explicit`)), /only this path is explicitly delivered/);
            assert.match(yield* native(wireRead(mergePath, `${stage}-main-real-unpublished`)), /original committed input/);
          }),
          async *VfsTeam() {
            const cwd = string((yield* h.route(team)).cwd);
            const ws = current(h);
            id ||= string(ws.goalId);
            assert.equal(ws.goalId, id);
            const initial = await h.observe(`${stage}-starting-mainline`);
            const live = initial.status;
            assert(!seen.has(live.instance)); seen.add(live.instance);
            assert.equal(live.views.VfsMain?.cwd, cwd);
            if (previous) {
              assert(live.epoch > previous.mount.epoch);
              assert.notEqual(live.views.VfsMain?.rootIdentity, previous.mount.views.VfsMain?.rootIdentity);
              assert(Number(live.views.VfsMain?.generation) > Number(previous.mount.views.VfsMain?.generation));
            }
            if (interrupted) {
              assert.equal(live.epoch, lastRecovered!.epoch);
              assert.notEqual(live.instance, interrupted.mount.instance);
              const priorMain = interrupted.mount.views.VfsMain;
              if (priorMain) {
                assert.notEqual(live.views.VfsMain?.rootIdentity, priorMain.rootIdentity);
                assert(Number(live.views.VfsMain?.generation) > priorMain.generation);
              }
              await assertStaleCutLease(ctx, h, stage, interrupted);
            }
            assert.equal(initial.stats.temporaryUsedBytes, 0, 'A new provider restored the old temporary pool');
            assert.equal(BigInt(initial.stats.dedupUniqueBytes), 0n);
            checkBudget(initial.stats);
            const baseline = yield* run(project('baseline', {}, `${stage}-baseline`));
            assert.equal(baseline.state, 'prepared');
            assert.equal(baseline.head, git.head);
            assertFiles(f, `${stage}-mainline-restored`, cwd, { [mainDraft]: round ? mainDraftText : baseText,
              [groupDraft]: baseText, [cutPath]: baseText, [mergePath]: expectedMerge, [dependency]: null, [modulePath]: null, [cutPressure]: null });
            if (final) {
              const reserved = interrupted?.atCut.install;
              assert(reserved && lastRecovered);
              assert.equal(lastRecovered.head, reserved.revision.revision);
              const expected = { state: 'merged', head: reserved.revision.revision, paths: reserved.paths };
              const beforeQuery = durable(h, id);
              for (const query of ['first', 'repeated']) {
                const receipt = yield* run(board(`${stage}-${query}-recovered-merge`, { action: 'conflicts', groupId: work, key: mergeKey }));
                assert.deepEqual(receipt.operation, expected);
              }
              assert.deepEqual(durable(h, id), beforeQuery, 'Querying the recovered receipt reinstalled the merge');
            }
            assert.deepEqual(viewBody(yield* mountedProbe('digest', `${stage}-pre-patch-digest`, cwd)), oracles[round]);
            if (!round) {
              yield* run(group(work, { memberNames: [alpha] }));
              const plan = yield* run(project('create', { text: 'Verify restart survival without implicit delivery', source: 'startup' }, `${stage}-plan`));
              assert.equal(plan.state, 'accepted');
              assert.equal(object(plan.goalPlan).revision, 1);
              yield* native(wireWrite(explicitPath, explicitText, `${stage}-explicit-write`));
              const saved = yield* run(project('save', { paths: [explicitPath], opKey: `${stage}-explicit-save` }));
              assert.equal(saved.state, 'saved');
              soleDelivery = yield* run(project('deliver', { paths: [explicitPath], opKey: explicitKey }, explicitKey));
              assert.equal(soleDelivery.state, 'delivered');
              assert.deepEqual(soleDelivery.accepted, [explicitPath]);
              yield* native(wireWrite(mainDraft, mainDraftText, `${stage}-mainline-draft`));
            }
            assert.deepEqual(yield* run(board(`${stage}-receipt-available`, { action: 'delivery', key: explicitKey })), soleDelivery);
            assert.deepEqual(viewBody(yield* mountedProbe(`patch ${round + 1}`, `${stage}-mounted-local-edit`, cwd)), oracles[round + 1]);
            const saved = yield* run(project('save', { paths: [binary], opKey: `${stage}-d1-save` }, `${stage}-d1-save`));
            assert.equal(saved.state, 'saved');
            assert.deepEqual(saved.paths, [binary]);
            mainHead = string(saved.head);
            assert(!knownHeads.has(mainHead)); knownHeads.add(mainHead);
            const patch = recordDelta(h, oracles[round + 1]!);
            const fork = yield* run(group(peerGroup, { memberNames: [peerActor] }));
            assert.equal(fork.state, 'accepted');
            assert.equal(object(fork.group).groupId, peerGroup);
            pressureBytes = Math.ceil(initial.stats.privateResidentBudgetBytes / windowBytes) * windowBytes + 4 * windowBytes;
            assert(pressureBytes > 4 * windowBytes && BigInt(pressureBytes) * 4n < reserveBytes);
            const spawned = yield* native(dispatch(`${stage}-native-experts`, [{ actor: alpha, name: alpha }, { actor: peerActor, name: peerActor }]));
            const first = markedJson((await arrived(`${stage}-alpha-dependency`)).text, 'RESTART_PROBE ');
            const second = markedJson((await arrived(`${stage}-peer-dependency`)).text, 'RESTART_PROBE ');
            const retained = viewBody(first);
            assert.deepEqual(viewBody(second), retained);
            dependencyDigests.add(retained.digest);
            assert.deepEqual([first.loaded, second.loaded], ['T-A20 disposable dependency', 'T-A20 disposable dependency']);
            const sharedBytes = BigInt(pressureBytes + Buffer.byteLength(moduleBody));
            const shared = await observeUntil(h, `${stage}-shared-stable`, stats => stats.dedupPending === 0 && stats.dedupInFlight === 0 &&
              stats.temporaryPendingBytes === 0 && BigInt(stats.dedupUniqueBytes) === sharedBytes && stats.dedupUniqueBodies === 2 &&
              BigInt(stats.dedupMatchedBytes) >= sharedBytes && stats.temporaryUsedBytes > 0);
            assert(shared.stats.privatePayloadBytes >= pressureBytes && shared.stats.privatePayloadBytes < pressureBytes * 2,
              'Sharing did not release the duplicate physical payload');
            const alphaView = shared.status.views[work], peerView = shared.status.views[peerGroup];
            assert(alphaView && peerView);
            assert.notEqual(alphaView.rootIdentity, peerView.rootIdentity);
            assert.equal(groupRecord(h, peerGroup).fork, mainHead);
            assert.equal(relative(alphaView.cwd, string(first.cwd)), '');
            assert.equal(relative(peerView.cwd, string(second.cwd)), '');
            assertFiles(f, `${stage}-shared-dependency-not-on-mainline`, cwd, { [dependency]: null, [modulePath]: null });
            pooled = await watchedPool(ctx, h, stage, shared.status, shared.stats, processIdentity(shared.status.pid), scratchRoots, gitRoot, helper);
            const sharedMemory = meter.sample(pooled.owner.pid, { identity: pooled.owner.identity, details: true });
            releaseFirst.resolve();
            const readBack = markedJson((await arrived(`${stage}-peer-last-reference`)).text, 'RESTART_PROBE ');
            assert.deepEqual(viewBody(readBack), retained);
            assert.equal(readBack.loaded, second.loaded);
            const retainedShare = await observeUntil(h, `${stage}-remaining-reference`, stats => BigInt(stats.dedupUniqueBytes) === sharedBytes &&
              stats.dedupUniqueBodies === 2 && stats.temporaryPendingBytes === 0);
            releaseLast.resolve();
            if (final) {
              await arrived(`${stage}-peer-release`);
              const released = await observeUntil(h, `${stage}-last-reference-released`, stats => stats.temporaryUsedBytes === 0 &&
                stats.temporaryPendingBytes === 0 && BigInt(stats.dedupUniqueBytes) === 0n && stats.dedupIndexEntries === 0);
              const stats = released.stats;
              assert.equal(stats.temporaryFileBytes, stats.temporaryFreeBytes, 'Pool has an unowned interval after its final live reference');
              ctx.record(`${stage}-release`, { stats, disk: diskUse(h) });
            }
            yield* joinNativeTasks(h, spawned, [alpha, peerActor], `${stage}-exact-native-expert-join`);
            const end = await h.observe(`${stage}-before-unmount`);
            sample = end.status;
            sourceHead = string(groupRecord(h, work).head);
            if (final) {
              const goal = yield* run(project('view', {}, `${stage}-current-goal`));
              const revision = object(goal.goalPlan).revision;
              assert(typeof revision === 'number' && Number.isSafeInteger(revision) && revision > 1);
              const completed = yield* run(project('complete', { revision }, `${stage}-complete-no-delivery`));
              assert.equal(completed.state, 'completed');
              assert.equal(object(completed.completion).revision, revision);
            }
            assertNotCataloged(h, retained);
            ctx.record(`${stage}-installed-mount`, { initial, shared, retainedShare, end, patch, mainHead, sourceHead,
              dependency: { kind: 'synthetic CommonJS dependency independently materialized by native Bash; no package manager',
                modulePath, payloadPath: dependency, mainlineAbsent: true, first, second, remainingReference: readBack,
                logicalBytesAcrossBranches: String(2n * sharedBytes), sharedUniqueBytes: shared.stats.dedupUniqueBytes },
              expectedCutText, expectedMerge, peerGroup, disk: diskUse(h), sharedMemory,
              memoryBeforeUnmount: meter.sample(sample.pid, { identity: pooled.owner.identity, details: true }),
              systemCache: meter.systemCache(), systemCacheAttribution: 'host-wide; not attributable to the provider' });
          },
          async *AlphaExpert() {
            const binding = yield* readBinding(h, alpha, work);
            const cwd = string(binding.cwd);
            const registered = (await h.observe(`${stage}-alpha-admission`)).status;
            const actual = registered.views[work];
            assert(actual);
            assert.deepEqual([actual.cwd, actual.rootIdentity, actual.generation], [cwd, binding.rootIdentity, binding.generation]);
            if (interrupted) {
              const prior = interrupted.mount.views[work];
              assert(prior);
              assert.notEqual(prior.rootIdentity, actual.rootIdentity);
              assert(actual.generation > prior.generation);
            }
            assertFiles(f, `${stage}-alpha-restored`, cwd, { [cutPath]: expectedCutText, [mainDraft]: baseText,
              [groupDraft]: round ? groupDraftText : baseText, [dependency]: null, [modulePath]: null, [cutPressure]: null });
            assert.deepEqual(viewBody(yield* mountedProbe('digest', `${stage}-old-fork-digest`, cwd)), original);
            if (!round) {
              yield* native(wireWrite(groupDraft, groupDraftText, `${stage}-alpha-ordinary-draft`));
              const key = `${stage}-existing-alpha-result`;
              const ready = yield* run(fileHandoff(key, 'ready', []));
              assert.equal(ready.state, 'succeeded');
              oldReceipt = storedHandoff(h, id, binding.attemptId, key);
              assert.equal(oldReceipt.state, ready.state);
              assert.equal(object(oldReceipt.result).disposition, ready.disposition);
              assert.equal(oldReceipt.rootIdentity, actual.rootIdentity);
              assert.equal(oldReceipt.mountGeneration, actual.generation);
            } else if (round === 1) {
              assert(oldReceipt);
              await deliverOldResult(ctx, h, id, oldReceipt, registered, binding);
            }
            if (preparingInstall) {
              yield* native(wireWrite(mergePath, mergedText, `${stage}-prepare-install-payload`));
              const ready = yield* run(fileHandoff(`${stage}-save-install-payload`, 'ready', [mergePath]));
              assert.equal(ready.state, 'succeeded');
              assert.equal(ready.disposition, 'saved');
              assert.deepEqual(ready.paths, [mergePath]);
            }
            yield* mountedProbe(`dependency-write ${pressureBytes}`, `${stage}-alpha-dependency`, cwd);
            await releaseFirst.promise;
            yield* mountedProbe('dependency-remove', `${stage}-alpha-release`, cwd);
            yield* run(reportHandoff(`${stage}-alpha-finished`, 'Verified original fork, recovered draft and isolated dependency.'));
          },
          async *[peerActor]() {
            const binding = yield* readBinding(h, peerActor, peerGroup);
            const cwd = string(binding.cwd);
            const observed = (await h.observe(`${stage}-fresh-fork-admission`)).status.views[peerGroup];
            assert(observed && observed.cwd === cwd && observed.rootIdentity === binding.rootIdentity && observed.generation === binding.generation);
            assertFiles(f, `${stage}-fresh-fork-excludes-private-data`, cwd, { [mainDraft]: baseText, [groupDraft]: baseText,
              [cutPath]: baseText, [mergePath]: expectedMerge, [dependency]: null, [modulePath]: null, [cutPressure]: null });
            assert.deepEqual(viewBody(yield* mountedProbe('digest', `${stage}-fresh-fork-digest`, cwd)), oracles[round + 1]);
            yield* mountedProbe(`dependency-write ${pressureBytes}`, `${stage}-peer-dependency`, cwd);
            await arrived(`${stage}-alpha-release`);
            yield* mountedProbe(`dependency-read ${pressureBytes}`, `${stage}-peer-last-reference`, cwd);
            await releaseLast.promise;
            if (final) yield* mountedProbe('dependency-remove', `${stage}-peer-release`, cwd);
            yield* run(reportHandoff(`${stage}-peer-finished`, 'Read fresh fork and independent last shared reference.'));
          },
        }, 115_000);
      } finally { releaseFirst.resolve(); releaseLast.resolve(); }
      assert(sample && pooled && oldReceipt && soleDelivery);
      const down = current(h);
      assert(!down.coordinator && !down.provider && !down.recovery, 'Installed OMP returned without releasing its exact team provider');
      stopped(ctx, h, stage, pooled);
      const real = await verifyReal(`${stage} installed shutdown`);
      previous = { mount: sample, git: real };
      const nextCut = cuts[round];
      if (!nextCut) break;
      const cutLabel = `cut-${nextCut.point}`;
      interrupted = await runRestartCut(ctx, h, cutLabel, nextCut.point, { teamId: id, groupId: work,
        path: preparingInstall ? mergePath : cutPath, bytes: nextCut.bytes, opKey: mergeKey, windowsPoolHelper: helper });
      assert(interrupted.stopped.oldPoolAbsent && interrupted.stopped.oldMountAbsent);
      assert.notEqual(interrupted.mount.instance, sample.instance);
      assert(interrupted.mount.epoch > sample.epoch);
      assert.equal(interrupted.before.sourceHead, sourceHead);
      assert.equal(interrupted.before.head, preparingInstall ? mainHead : sourceHead);
      const { before, after } = await recover(ctx, h, cutLabel, interrupted, id);
      lastRecovered = after;
      recovered.push({ point: nextCut.point, oldEpoch: interrupted.mount.epoch, resumedEpoch: after.epoch, sourceHead, before: before.head, after: after.head });
      for (const version of before.versions) assert(after.versions.some(row => JSON.stringify(row) === JSON.stringify(version)), 'Recovery lost retained version history');
      if (preparingInstall) {
        const reserved = interrupted.atCut.install;
        assert(reserved, 'No original reservation stood between native install and receipt');
        assert.deepEqual([reserved.groupId, reserved.opKey, reserved.source, reserved.main, reserved.paths],
          [work, mergeKey, sourceHead, mainHead, [mergePath]]);
        assert.equal(before.head, mainHead);
        assert.notEqual(reserved.revision.revision, mainHead);
        assert.equal(after.head, reserved.revision.revision);
        const accepted = after.versions.filter(row => object(row).revision === reserved.revision.revision);
        assert.equal(accepted.length, 1);
        assert.equal(after.versions.length, before.versions.length + 1);
        assert.equal(before.pushes.length, 0);
        assert.equal(after.pushes.length, 1);
        const op = after.pushes[0]!;
        assert.deepEqual([op.group_id, op.op_key], [reserved.groupId, reserved.opKey]);
        assert.deepEqual(json(op.result), { state: 'merged', head: reserved.revision.revision, paths: reserved.paths });
        assert.deepEqual(json(string(op.accepted_range)), { base: reserved.base, head: reserved.source });
        ctx.record(`${cutLabel}-accepted-reservation`, { reserved, accepted: accepted[0], receipt: op });
        expectedMerge = mergedText;
      } else {
        assert.equal(after.head, before.head);
        assert.deepEqual(after.versions, before.versions);
        assert.deepEqual(after.pushes, before.pushes);
        if (nextCut.point !== 'before-tail') expectedCutText = nextCut.bytes;
      }
      await verifyReal(`${cutLabel} stopped reconciliation`);
    }
    assert(previous && lastRecovered);
    const busy = await runBusyWriterCut(ctx, h, 'busy-writer-unmount', { teamId: id, groupId: work,
      path: groupDraft, bytes: groupDraftText, windowsPoolHelper: helper });
    assert(busy.writableHandles > 0 && busy.stopped.oldMountAbsent && busy.stopped.oldPoolAbsent && busy.writerExitCode === 0);
    await verifyReal('final busy-writer teardown');
    const end = durable(h, id);
    assert.deepEqual(end.pushes, lastRecovered.pushes);
    assert.deepEqual(end.deliveries, lastRecovered.deliveries);
    assert.deepEqual(end.deliverySteps, lastRecovered.deliverySteps);
    assert.equal(end.deliveries.length, 1);
    for (const head of knownHeads) assert(end.versions.some(version => object(version).revision === head), `Missing prior saved head ${head}`);
    const deltas = oracles.slice(1).map(body => recordDelta(h, body));
    assert.equal(dependencyDigests.size, 1, 'Not all repeated pools used the same deterministic workload');
    ctx.record('installed-tools-result', { caseId: ctx.caseId, packageSha256: proof.archiveSha256, evidence: relative(ctx.out, h.evidence.dir),
      teamId: id, recovered, distinctInstalledMounts: seen.size, dependencyDigests: [...dependencyDigests],
      persisted: end, deltas, original, disk: diskUse(h), git: previous.git });
  } catch (error) { failure = error; throw error; }
  finally {
    try { await h.dispose(); }
    catch (cleanup) {
      if (failure === undefined) throw cleanup;
      throw new AggregateError([failure, cleanup], `${failure}\nFixture cleanup also failed: ${cleanup}`);
    }
  }
}
