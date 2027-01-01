import assert from 'node:assert/strict';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { closeSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync,
  realpathSync, renameSync, rmSync, statfsSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { backend, filename, target } from '../../bin/workspace-component.mjs';
import { assertNativeLeaseStopped } from '../../src/storage/workspace-leases.ts';
import { LiveEvidence } from '../autonomous-team-evidence.ts';
import { liveRpc } from '../autonomous-team-rpc.ts';
import { json, type Json, type ToolResult } from '../p0-driver.ts';
import { arrived, assertFiles, board, dispatch, group, native, object, project, rejected, run, savedBoard, scripted, string, wait,
  workspaceProvider } from '../p1-live-driver.ts';
import { checkout, inside, installedPackage, sha256, verifyInstallation, type InstalledPackage } from '../team-acceptance-install.ts';
import { fileHandoff, reportHandoff } from '../team-installed-scenario.ts';
import type { VfsCaseContext } from './vfs-evidence.ts';
import { alpha, alternate, bash, beta, joinNativeTasks, mainScript, markedJson, peer, team, VfsOmp, wireRead, wireWrite, work } from './vfs-omp.ts';
import { ancestry, deliveryPath, sources } from './vfs-tools-sources.ts';

const MiB = 1024 * 1024;
const byteLength = 16 * MiB;
const patchOffset = 8 * MiB + 4096;
const binary = 'src/upgrade-payload.bin';
const draft = 'src/upgrade-draft.txt';
const branchDraft = 'src/upgrade-branch-draft.txt';
const ignored = 'pressure/alpha.bin';
const basis = 'src/upgrade-original.txt';
const oldDeliveryKey = 'vfs17-explicit-delivery';
const pendingTable = 'workspace_object_upgrade';
const catalogId = 0x4f4d5044;
const prompt = 'P0-fixture-command: run the fixed upgrade acceptance steps in the disposable project; never commit.';
const mountedDraft = 'old ordinary coordinator draft\n';
const expertDraft = 'old ordinary expert draft\n';
const delivered = 'vfs17 explicitly delivered bytes\n';
const decoy = 'REAL_WORKTREE_DECOY_DO_NOT_USE\n';
const oldFormat = 11;
const dist = join('native', 'workspace', 'dist', target);
const legacyError = /(?:no such column|has no column named)\s*:\s*[\w.]*\bformat\b/i;
const bindingError = /interrupted upgrade identity changed/i;
const expertDeliveryDenied = /Validation failed for tool "board_query":\s*-\s*action: action must be [^\n]*\(was "delivery"\)/;
const componentError = /Workspace component capability mismatch for .*Reinstall the matching Conductor package/i;

// Runs in the real Git seed directory only for "seed", otherwise in the
// dispatched mounted cwd. Never holds the large input or result in memory.
const payloadProbe = String.raw`const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const path = 'src/upgrade-payload.bin';
const size = 16 * 1024 * 1024;
const offset = 8 * 1024 * 1024 + 4096;
const mode = process.argv[2];
assert(['seed', 'patch', 'digest', 'first-page'].includes(mode));
const fd = fs.openSync(path, mode === 'seed' ? 'wx' : mode === 'patch' ? 'r+' : 'r');
const chunk = Buffer.allocUnsafe(mode === 'first-page' ? 4096 : 256 * 1024);
const hash = createHash('sha256');
function write(bytes, at) { assert.equal(fs.writeSync(fd, bytes, 0, bytes.length, at), bytes.length); }
function read(at, bytes) {
  let n = 0;
  while (n < bytes) {
    const got = fs.readSync(fd, chunk, n, bytes - n, at + n);
    assert(got > 0, 'short native read');
    n += got;
  }
  hash.update(chunk.subarray(0, bytes));
}
let hashed = size;
try {
  if (mode === 'patch') write(Buffer.alloc(4096, 0x6d), offset);
  if (mode === 'first-page') {
    hashed = 4096;
    read(0, hashed);
  } else {
    let word = 0x539e7f41;
    for (let at = 0; at < size; at += chunk.length) {
      if (mode === 'seed') {
        for (let p = 0; p < chunk.length; p += 4) {
          word ^= word << 13; word ^= word >>> 17; word ^= word << 5;
          chunk.writeUInt32LE(word >>> 0, p);
        }
        write(chunk, at);
        hash.update(chunk);
      } else read(at, chunk.length);
    }
  }
  assert.equal(fs.fstatSync(fd).size, size);
} finally { fs.closeSync(fd); }
console.log('UPGRADE_PAYLOAD ' + JSON.stringify({ mode, size, hashed, sha256: hash.digest('hex'), cwd: fs.realpathSync('.') }));
`;

const statePath = (h: VfsOmp) => join(control(h), 'state.db');
const objectPath = (h: VfsOmp) => join(control(h), 'objects.db');
const control = (h: VfsOmp) => join(h.fixture.cwd, '.omp', 'conductor');
const deliveryQuery = (label: string) => board(label, { action: 'delivery', teamName: team, key: oldDeliveryKey });
const current = (h: VfsOmp) => object(savedBoard(h.fixture).workspace);
const logicalTeam = (h: VfsOmp) => {
  const ws = current(h);
  return { goalId: ws.goalId, baselineId: ws.baselineId, head: ws.head, name: ws.teamName };
};

function stopped(h: VfsOmp) {
  const ws = current(h);
  assert(!ws.provider && !ws.coordinator && !ws.recovery, 'A stopped upgrade fixture must have no live or retained ownership');
  return ws;
}

function fileSha(path: string, override?: { at: number; bytes: Buffer }, limit = Infinity) {
  const fd = openSync(path, 'r');
  const hash = createHash('sha256');
  const chunk = Buffer.allocUnsafe(256 * 1024);
  try {
    let at = 0;
    while (at < limit) {
      const n = readSync(fd, chunk, 0, Math.min(chunk.length, limit - at), null);
      if (n === 0) break;
      if (override) {
        const start = Math.max(at, override.at), end = Math.min(at + n, override.at + override.bytes.length);
        if (start < end) override.bytes.copy(chunk, start - at, start - override.at, end - override.at);
      }
      hash.update(chunk.subarray(0, n));
      at += n;
    }
    assert(limit === Infinity || at === limit, `Cannot hash ${limit} bytes from ${path}`);
    return hash.digest('hex');
  } finally { closeSync(fd); }
}

function fileInventory(root: string) {
  const files: Record<string, string> = {};
  function walk(dir: string) {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const info = lstatSync(path);
      if (info.isDirectory()) walk(path);
      else {
        assert(info.isFile(), `Unexpected fixture link: ${path}`);
        // A WAL reader can create SHM and an empty WAL without committing any pages.
        if (/\.db-shm$/.test(name) || (/\.db-wal$/.test(name) && info.size === 0)) continue;
        files[relative(root, path)] = fileSha(path);
      }
    }
  }
  if (existsSync(root)) walk(root);
  return files;
}

function catalogFacts(h: VfsOmp) {
  using state = new Database(statePath(h), { readonly: true, strict: true });
  using objects = new Database(objectPath(h), { readonly: true, strict: true });
  const version = (db: Database) => db.query<{ user_version: number }, []>('PRAGMA user_version').get()!.user_version;
  const stateVersion = version(state), objectVersion = version(objects);
  const goalColumn = stateVersion === 0 ? 'format' : 'goal_format';
  const kindColumn = objectVersion === 0 ? 'kind' : 'full_kind';
  return { stateVersion, objectVersion, application: objects.query('PRAGMA application_id').get(),
    hasIntent: !!state.query('SELECT 1 FROM sqlite_schema WHERE name=?').get(pendingTable),
    goals: state.query(`SELECT id,${goalColumn} AS format,snapshot FROM goals ORDER BY id`).all(),
    full: objects.query(`SELECT id, digest, size, ${kindColumn} AS kind FROM content_objects ORDER BY id`).all() };
}

function ledger(h: VfsOmp) {
  using db = new Database(statePath(h), { readonly: true, strict: true });
  return Object.fromEntries(['workspace_baselines', 'workspace_versions', 'workspace_branch_operations', 'workspace_team_deliveries',
    'workspace_team_delivery_steps'].map(table => [table, db.query(`SELECT * FROM ${table} ORDER BY 1,2`).all()]));
}

function launchWith(h: VfsOmp, install: InstalledPackage) {
  h.fixture.launcherOverride = install.launcher;
  h.fixture.env.VFS_OBSERVE_MODULE = join(install.pkgDir, 'src', 'workspace', 'provider.ts');
  // The existing read-only observer writes an exclusive rendezvous each launch.
  const endpoint = join(h.fixture.dir, 'read-only-observer-endpoint');
  if (existsSync(endpoint)) unlinkSync(endpoint);
  h.evidence.note('upgrade-installed-entry', { ...install.pkgEvidence, launcher: install.launcher });
}

async function previousProof(ctx: VfsCaseContext, install: InstalledPackage) {
  const { pkgDir, launcher, pkgEvidence } = install;
  const modules = dirname(dirname(pkgDir));
  assert.equal(basename(modules), 'node_modules');
  assert(!existsSync(join(pkgDir, 'native', 'workspace', 'core.hpp')), 'Previous input must be an installed distribution, not a checkout');
  assert.equal(pkgEvidence.version, '0.9.5', 'Previous must be the frozen ABI 17 Conductor release line');
  const dependencies = Object.fromEntries(['pi-coding-agent', 'pi-natives', 'pi-utils'].map(name => {
    const spec = `@oh-my-pi/${name}`;
    const dir = realpathSync.native(join(modules, spec));
    const entry = realpathSync.native(Bun.resolveSync(name === 'pi-coding-agent' ? `${spec}/cli.js` : spec, dirname(launcher)));
    assert(inside(modules, dir) && inside(dir, entry), `Previous OMP package ${spec} was not resolved from the supplied installation`);
    const version = json(readFileSync(join(dir, 'package.json'), 'utf8')).version;
    assert.equal(version, '19.9.1', `Unexpected previous OMP version for ${spec}`);
    return [spec, { version, entry, sha256: fileSha(entry) }];
  }));
  const provider = join(pkgDir, dist, filename);
  const manifest = object(pkgEvidence.component);
  assert.deepEqual([manifest.platform, manifest.arch, manifest.backend, manifest.protocol, manifest.enabled],
    [process.platform, process.arch, backend, 17, true]);
  assert.equal(manifest.sha256, fileSha(provider));
  const capability = string(manifest.capability);
  assert.equal(capability, `content-objects+collect-v2+discovery-fence-v${process.platform === 'darwin' ? 0 : 1}` +
    '+mapping-attestation-v2+retained-sources-v1+directory-mount-v1+writer-release-v1+mount-idle-v1+git-baseline-v1' +
    '+ephemeral-ignore-v1+temporary-pool-v1+unified-budget-v1+live-checkpoint-status-v1+temporary-sharing-v1');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(path|pathext|systemroot|windir|comspec|lang|systemdrive)$/i.test(key)));
  const { stdout, exitCode } = await ctx.run('previous-provider-probe', [provider, '--probe'], { env, cwd: pkgDir, timeoutMs: 5000 });
  const probe = stdout.toString().trim();
  assert.equal(exitCode, 0);
  const fields = /^OMP-WORKSPACE 17 (\w+) [1-9]\d* ([\w+-]+)$/.exec(probe);
  assert.deepEqual(fields?.slice(1), [backend, capability]);
  const runtime = join(pkgDir, 'runtime', target, process.platform === 'win32' ? 'omp-conductor.exe' : 'omp-conductor');
  ctx.record('previous-installation', { ...pkgEvidence, launcher, runtime, runtimeSha256: fileSha(runtime), provider, dependencies, probe });
}

type PriorRun = { receipt: Json; oldMount: string };
async function populatePrevious(h: VfsOmp): Promise<PriorRun> {
  let receipt: Json | undefined, oldMount: string | undefined;
  await h.run({
    Main: () => mainScript(h, async function* () {
      await h.driver.until(oldDeliveryKey, () => h.driver.get(oldDeliveryKey), h.runDeadline - performance.now());
      receipt = yield* run(deliveryQuery('previous-main-receipt'));
      assert.equal(receipt.state, 'delivered');
      assert.deepEqual(receipt.accepted, [deliveryPath]);
      assert.equal(receipt.opKey, oldDeliveryKey);
      assert.match(yield* native(wireRead(deliveryPath, 'previous-main-real-bytes')), /vfs17 explicitly delivered bytes/);
    }),
    async *VfsTeam() {
      const identity = yield* h.route(team);
      oldMount = workspaceProvider(h.fixture).instance;
      const main = string(identity.cwd);
      assertFiles(h.fixture, 'old baseline', main, { [basis]: 'original committed input\n', [deliveryPath]: ancestry });
      yield* native(wireWrite(draft, mountedDraft, 'previous-main-ordinary-draft'));
      const { stats } = await h.observe('previous-resident-budget');
      const budget = stats.privateResidentBudgetBytes;
      assert(budget > 0 && budget <= 80 * MiB);
      const allocated = (Math.ceil(budget / (256 * 1024)) + 4) * (256 * 1024);
      const sample = markedJson(yield* native(bash(`node vfs-probe.cjs pressure ${allocated} alpha`, 'previous-ignored-write', 35)), 'VFS_PRESSURE ');
      const reread = markedJson(yield* native(bash(`node vfs-probe.cjs pressure-read ${allocated} alpha`, 'previous-ignored-reread', 35)), 'VFS_PRESSURE ');
      const later = await h.observe('previous-ignored-spill');
      assert.deepEqual([reread.path, reread.size, reread.sha256], [ignored, allocated, sample.sha256]);
      assert(later.stats.temporaryFileHighWaterBytes > 0 && later.stats.temporaryWriteBytes > stats.temporaryWriteBytes &&
        later.stats.temporaryReadBytes > stats.temporaryReadBytes, 'The old ignored file did not travel through the real temporary pool');
      yield* run(group(work, { memberNames: [alpha, peer] }));
      yield* run(group(alternate, { memberNames: [beta] }));
      const spawned = yield* native(dispatch('previous-independent-experts', [{ actor: alpha, name: alpha }, { actor: beta, name: beta }]));
      await arrived(h.driver, 'previous-saved-submit');
      assertFiles(h.fixture, 'old merged but not yet delivered', main, { [draft]: mountedDraft, [deliveryPath]: delivered, [branchDraft]: null });
      assertFiles(h.fixture, 'old real before explicit delivery', h.fixture.cwd, { [deliveryPath]: ancestry });
      const accepted = yield* run(project('deliver', { paths: [deliveryPath], opKey: oldDeliveryKey }, oldDeliveryKey));
      assert.equal(accepted.state, 'delivered');
      assert.deepEqual(accepted.written, [deliveryPath]);
      yield* joinNativeTasks(h, spawned, [alpha, beta], 'previous-expert-settlement');
    },
    async *AlphaExpert() {
      const identity = yield* h.route(alpha);
      assertFiles(h.fixture, 'old writer forked from saved base', string(identity.cwd), { [deliveryPath]: ancestry, [draft]: null, [ignored]: null });
      yield* native(wireWrite(deliveryPath, delivered, 'previous-expert-write'));
      yield* native(wireWrite(branchDraft, expertDraft, 'previous-expert-unselected-draft'));
      const saved = yield* run(fileHandoff('previous-ready-selected', 'ready', [deliveryPath]));
      assert.equal(saved.disposition, 'saved');
      assert.deepEqual(saved.paths, [deliveryPath]);
      const merged = yield* run(fileHandoff('previous-saved-submit', 'submit', []));
      assert.equal(merged.state, 'succeeded');
      assert.equal(merged.disposition, 'merged');
      assert.deepEqual(merged.paths, [deliveryPath]);
    },
    async *BetaExpert() {
      const identity = yield* h.route(beta);
      assertFiles(h.fixture, 'old independent expert cannot see private writes', string(identity.cwd),
        { [basis]: 'original committed input\n', [draft]: null, [branchDraft]: null, [ignored]: null });
      rejected(yield board('previous-expert-cannot-inspect-delivery', { action: 'delivery', key: oldDeliveryKey }), expertDeliveryDenied);
      yield* run(reportHandoff('previous-independent-report', 'Observed the original mounted inputs and separate branch.'));
    },
  });
  assert(receipt && oldMount);
  stopped(h);
  return { receipt, oldMount };
}

// Failure evidence comes from the same installed RPC/task path as the healthy
// run, not a call to a storage helper. The result may arrive during task
// admission or in the native terminal envelope for a queued task.
async function refuse(ctx: VfsCaseContext, h: VfsOmp, install: InstalledPackage, label: string, expected: RegExp,
  names: readonly string[] = [team]) {
  const f = h.fixture;
  const evidence = new LiveEvidence(ctx.out, label, install.launcher);
  const traceStart = f.evidence.trace.length;
  const originalLauncher = f.launcherOverride;
  f.launcherOverride = install.launcher;
  const replies: ToolResult[] = [];
  const errors: string[] = [];
  let completed = false;
  let blocked: unknown;
  const driver = scripted(f, {
    async *Main() {
      for (const name of names) {
        const result: ToolResult = yield dispatch(`${label}-${name}`, [{ actor: name, name }]);
        const failed = [result];
        const admitted = /\(job `([\w.-]+)`\)/.exec(result.text)?.[1];
        const failureEnvelope = /<task-result [^>]*status="(?:failed|aborted|cancelled)"/i;
        if (admitted) {
          // The RPC watchdog bounds this wait; a queued event can interrupt an individual status read.
          for (let attempt = 1; ; attempt++) {
            const status: ToolResult = yield wireRead(`proc://${admitted}`, `${label}-job-${name}-${attempt}`);
            failed.push(status);
            if (status.error && status.text.startsWith('Skipped due to a queued ')) continue;
            const header = /^([\w.-]+) \[task\] — ([\w-]+) — /m.exec(status.text);
            assert(header && header[1] === admitted, `Missing native outcome for ${admitted}: ${status.text}`);
            if (header[2] !== 'running' && header[2] !== 'queued') {
              assert(/^(?:failed|aborted|cancelled)$/.test(header[2]!) || failureEnvelope.test(status.text),
                `The rejected native task reported success: ${status.text}`);
              assert.match(status.text, expected, `Wrong terminal refusal for ${admitted}`);
              break;
            }
            failed.push(yield wait(`${label}-wait-${name}-${attempt}`));
          }
        } else {
          assert(result.error === true || failureEnvelope.test(result.text), `The task for ${name} did not report failure: ${result.text}`);
          assert.match(result.text, expected, `Wrong immediate refusal for ${name}`);
        }
        replies.push(...failed);
        errors.push(failed.at(-1)!.text);
      }
      completed = true;
    },
  });
  try { await liveRpc(f, evidence, prompt, { deadline: 42_000 }); }
  catch (error) { blocked = error; }
  finally {
    driver.stop();
    f.launcherOverride = originalLauncher;
  }
  const processExit = evidence.trace.findLast(entry => entry.event === 'rpc-exit');
  assert(processExit && processExit.timedOut === false, `${label}: the installed launcher never reached its expected refusal`);
  const stderr = join(evidence.dir, 'stderr.txt');
  const diagnostic = existsSync(stderr) ? readFileSync(stderr, 'utf8') : '';
  for (const name of names) assert(!driver.entered.has(name), `${label}: refused coordinator ${name} entered a model turn`);
  ctx.record(label, { trace: relative(ctx.out, evidence.dir), stderr: diagnostic, completed, processExit, replies,
    fixedInput: f.evidence.trace.slice(traceStart), ...(blocked !== undefined && { error: String(blocked) }) });
  if (driver.failure) throw driver.failure;
  if (blocked) throw blocked;
  assert(completed && replies.length >= names.length, `${label}: no native task refusal`);
  return { refusal: errors.join('\n'), transcript: `${diagnostic}\n${JSON.stringify(replies)}\n${JSON.stringify(evidence.trace.filter(entry => entry.event === 'rpc-frame'))}` };
}

async function refuseOldCollection(ctx: VfsCaseContext, h: VfsOmp, previous: InstalledPackage) {
  const f = h.fixture;
  const evidence = new LiveEvidence(ctx.out, 'old-cannot-collect-upgraded-project', previous.launcher);
  const originalLauncher = f.launcherOverride;
  f.launcherOverride = previous.launcher;
  try {
    await liveRpc(f, evidence, '/collect-team', { deadline: 20_000, local: true, confirm(title) {
      throw new Error(`Old collector reached an approval instead of refusing the storage format: ${title}`);
    } });
  } finally {
    f.launcherOverride = originalLauncher;
  }
  const notices = evidence.trace.flatMap(entry => entry.event === 'rpc-frame' && object(entry.frame).method === 'notify'
    ? [object(entry.frame).message] : []);
  ctx.record('old-cannot-collect-upgraded-project', { path: relative(ctx.out, evidence.dir), notices });
  assert.match(JSON.stringify(notices), legacyError);
}

function mixedInstall(parent: string, host: InstalledPackage, component: InstalledPackage) {
  const modules = join(parent, 'node_modules');
  const pkg = join(modules, '@chaorenex1', 'omp-conductor');
  mkdirSync(dirname(pkg), { recursive: true });
  cpSync(host.pkgDir, pkg, { recursive: true, errorOnExist: true, force: false });
  const omp = join(dirname(dirname(host.pkgDir)), '@oh-my-pi');
  symlinkSync(omp, join(modules, '@oh-my-pi'), process.platform === 'win32' ? 'junction' : 'dir');
  for (const name of [filename, 'manifest.json']) copyFileSync(join(component.pkgDir, dist, name), join(pkg, dist, name));
  const mixed = installedPackage(join(pkg, 'bin', 'omp-conductor.mjs'));
  assert.equal(mixed.pkgEvidence.launcherSha256, host.pkgEvidence.launcherSha256);
  assert.equal(fileSha(join(mixed.pkgDir, dist, filename)), object(component.pkgEvidence.component).sha256);
  assert.deepEqual(mixed.pkgEvidence.component, component.pkgEvidence.component);
  return mixed;
}

// Reuse the validated real-root and Git identities (stored in the control
// data) without mutating the healthy catalog/control pair. Each negative gets
// a separate physical copy of that stopped pair and its durable journal files.
async function controlCopy(h: VfsOmp, label: string, work: () => Promise<void>, damaged?: VfsCaseContext) {
  const prior = stopped(h);
  const live = control(h), healthy = join(h.fixture.dir, `${label}-pristine-control`);
  const expected = fileInventory(live);
  renameSync(live, healthy);
  cpSync(healthy, live, { recursive: true, filter: path => !/\.db-shm$/.test(path) });
  assert.deepEqual(fileInventory(live), expected);
  await work();

  // A failed restore can deliberately retain a checkpoint fence. Prove shutdown
  // without clearing it or asking the damaged copy to repair itself.
  const ws = current(h);
  if (damaged && (ws.provider || ws.coordinator)) {
    const cleanup = object(ws.cleanupProgress);
    assert.deepEqual([ws.goalId, ws.teamName, ws.runEpoch, cleanup.goalId, cleanup.runEpoch, cleanup.stage],
      [prior.goalId, prior.teamName, Number(prior.runEpoch) + 1, ws.goalId, ws.runEpoch, 'blocked']);
    assert(!ws.recovery && ws.coordinator && object(ws.coordinatorLaunch).phase === 'cleaning');
    const owners = await h.verifyStoppedOwners(ws);
    const leases = [];
    for (const journal of [false, true]) {
      const folder = journal ? join(live, 'checkpoints') : live;
      for (const name of readdirSync(folder)) {
        if (!(journal ? name.endsWith('.lease') : /^workspace(?:-.*)?\.lock$/.test(name))) continue;
        assertNativeLeaseStopped(h.fixture.cwd, live, name, journal);
        leases.push(name);
      }
    }
    assert(leases.includes(`workspace-${ws.nativeScope}.lock`), 'No matching provider lease in failed copy');
    assert.deepEqual(current(h), ws, 'Failed-copy state changed during lease checks');
    damaged.record(`${label}-stopped`, { owners, leases, cleanup, mount: ws.provider && object(ws.provider).mountRoot });
  } else stopped(h);
  renameSync(live, join(h.fixture.dir, `${label}-fault-control`));
  renameSync(healthy, live);
  assert.deepEqual(fileInventory(live), expected);
}

type Delta = { digest: string; size: number; base_kind: number; base_digest: string; base_size: number; visible: number;
  git_pin: string; git_commit: string; git_oid: string; ranges: Uint8Array; seal: string };

function reseal(row: Delta) {
  const fields = [row.digest, row.size, row.base_kind, row.base_digest, row.base_size, row.visible, row.git_pin, row.git_commit, row.git_oid];
  return createHash('sha256').update(`D1\n${fields.join('\n')}\n`, 'ascii').update(row.ranges).digest('hex');
}

async function healthyUpgrade(h: VfsOmp, previous: PriorRun, head: string,
  original: string, expected: string) {
  const before = logicalTeam(h);
  let savedHead: string | undefined;
  await h.run({
    Main: () => mainScript(h, async function* () {
      await arrived(h.driver, 'upgraded-project-baseline');
      assert.deepEqual(yield* run(deliveryQuery('upgraded-main-receipt')), previous.receipt);
      assert.match(yield* native(wireRead(deliveryPath, 'upgraded-main-real-delivery')), /vfs17 explicitly delivered bytes/);
    }),
    async *VfsTeam() {
      const { cwd } = yield* h.route(team);
      assert.notEqual(workspaceProvider(h.fixture).instance, previous.oldMount);
      assert.deepEqual(logicalTeam(h), before, 'Upgrade changed the prior accepted head or baseline before any new save');
      const baseline = yield* run(project('baseline', {}, 'upgraded-project-baseline'));
      assert.equal(baseline.state, 'prepared');
      assert.equal(baseline.head, head);
      assertFiles(h.fixture, 'upgraded mounted legacy files', string(cwd), { [basis]: 'original committed input\n', [deliveryPath]: delivered,
        [draft]: mountedDraft, [branchDraft]: null, [ignored]: null });
      assert.deepEqual(yield* run(board('upgraded-coordinator-receipt', { action: 'delivery', key: oldDeliveryKey })), previous.receipt);
      const spawned = yield* native(dispatch('upgraded-prior-group-reader', [{ actor: peer, name: peer }]));
      yield* joinNativeTasks(h, spawned, [peer], 'upgraded-reader-settlement');
      const base = markedJson(yield* native(bash('node upgrade-payload.cjs digest', 'upgraded-binary-baseline', 30)), 'UPGRADE_PAYLOAD ');
      assert.deepEqual([base.hashed, base.sha256], [byteLength, original]);
      const edited = markedJson(yield* native(bash('node upgrade-payload.cjs patch', 'upgraded-native-delta-edit', 30)), 'UPGRADE_PAYLOAD ');
      assert.deepEqual([edited.hashed, edited.sha256], [byteLength, expected]);
      const saved = yield* run(project('save', { paths: [binary], opKey: 'candidate-save-real-delta' }, 'candidate-save-real-delta'));
      assert.equal(saved.state, 'saved');
      assert.deepEqual(saved.paths, [binary]);
      savedHead = string(saved.head);
      assert.notEqual(savedHead, before.head);
      assert.equal(current(h).head, savedHead);
    },
    async *PeerExpert() {
      const { cwd } = yield* h.route(peer);
      assertFiles(h.fixture, 'old group restored only its own draft', string(cwd),
        { [deliveryPath]: delivered, [draft]: null, [branchDraft]: expertDraft, [ignored]: null });
      rejected(yield board('upgraded-expert-cannot-inspect-delivery', { action: 'delivery', key: oldDeliveryKey }), expertDeliveryDenied);
      yield* run(reportHandoff('candidate-recovered-peer-report', 'Read the preserved prior expert branch after restart.'));
    },
  });
  stopped(h);
  assert(savedHead, 'Candidate did not save a new mainline revision');
  return savedHead;
}

async function coldRead(h: VfsOmp, candidate: InstalledPackage, expected: string, firstPage: string, phase: string) {
  launchWith(h, candidate);
  await h.run({
    Main: () => mainScript(h),
    async *VfsTeam() {
      const { cwd } = yield* h.route(team);
      const page = markedJson(yield* native(bash('node upgrade-payload.cjs first-page', `${phase}-native-first-page`, 25)), 'UPGRADE_PAYLOAD ');
      assert.deepEqual([page.hashed, page.sha256], [4096, firstPage]);
      const full = markedJson(yield* native(bash('node upgrade-payload.cjs digest', `${phase}-full-mounted-digest`, 30)), 'UPGRADE_PAYLOAD ');
      assert.deepEqual([full.hashed, full.sha256], [byteLength, expected]);
      assertFiles(h.fixture, `${phase}-preserved-small-inputs`, string(cwd), { [basis]: 'original committed input\n',
        [deliveryPath]: delivered, [draft]: mountedDraft, [ignored]: null });
    },
  });
  stopped(h);
}

export async function case16(ctx: VfsCaseContext) {
  assert(ctx.caseId === 'T-A16' && ctx.candidate && ctx.candidateArchive && ctx.previous);
  const previous = installedPackage(ctx.previous), candidate = installedPackage(ctx.candidate);
  const oldModules = dirname(dirname(previous.pkgDir)), newModules = dirname(dirname(candidate.pkgDir));
  assert.notEqual(previous.launcher, candidate.launcher);
  assert.notEqual(realpathSync.native(oldModules), realpathSync.native(newModules), 'Supply independently installed predecessor and candidate packages');
  const proof = await verifyInstallation(candidate, ctx.candidateArchive, [checkout, oldModules, newModules]);
  assert.equal(object(proof.component).protocol, 18);
  for (const [name, dep] of Object.entries(proof.dependencies)) assert.equal(dep.version, '19.9.1', `Unexpected candidate ${name} version`);
  ctx.record('candidate-installation', proof);
  await previousProof(ctx, previous);
  const capacity = statfsSync(tmpdir(), { bigint: true });
  assert(capacity.bavail * capacity.bsize >= 512n * 1024n * 1024n, 'T-A16 needs 512 MiB free on the disposable repository and shadow install volume');
  const h = new VfsOmp(ctx.out, previous, 'installed-upgrade-team');
  let failure: unknown;
  const f = h.fixture;
  ctx.record('upgrade-entry-trace', { path: relative(ctx.out, h.evidence.dir), packageSha256: proof.archiveSha256,
    previous: previous.launcher, candidate: candidate.launcher });
  try {
    h.seed({ ...sources, [basis]: 'original committed input\n', 'upgrade-payload.cjs': payloadProbe });
    const base = markedJson(f.execute('node', ['upgrade-payload.cjs', 'seed']), 'UPGRADE_PAYLOAD ');
    assert.equal(base.hashed, byteLength);
    const sourceFile = join(f.cwd, binary);
    const original = fileSha(sourceFile);
    assert.equal(original, base.sha256);
    const patch = Buffer.alloc(4096, 0x6d);
    const expected = fileSha(sourceFile, { at: patchOffset, bytes: patch });
    assert.notEqual(expected, original);
    const firstPage = fileSha(sourceFile, undefined, 4096);
    h.commitSeed();
    const head = f.git('rev-parse', 'HEAD').trim();
    const historical = await populatePrevious(h);
    const oldTeam = logicalTeam(h);
    const oldCatalog = catalogFacts(h);
    assert.deepEqual([oldCatalog.stateVersion, oldCatalog.objectVersion, oldCatalog.hasIntent], [0, 0, false]);
    assert.deepEqual(oldCatalog.goals.map(row => object(row).format), [oldFormat]);
    assert(oldCatalog.full.length > 0, 'Previous installed package did not persist any full objects');
    const oldLedger = ledger(h);
    const stableGit = f.gitState('old installed team stopped after delivery');
    assertFiles(f, 'old disk delivery but no private data', f.cwd, { [deliveryPath]: delivered, [draft]: null, [branchDraft]: null, [ignored]: null });
    ctx.record('old-stopped-images', { team: oldTeam, history: historical, catalog: oldCatalog, ledger: oldLedger });

    for (const [label, host, component] of [ ['candidate-old-component', candidate, previous], ['old-candidate-component', previous, candidate] ] as const) {
      const shadow = join(f.dir, label);
      try {
        const mixed = mixedInstall(shadow, host, component);
        await controlCopy(h, label, async () => {
          const before = fileInventory(control(h));
          if (host === candidate) {
            // The installed wrapper must stop before the host can admit even a Main prompt.
            const args = f.args();
            args[1] = mixed.launcher;
            const result = await ctx.run(label, [...args, '--mode', 'rpc'], { cwd: f.cwd, env: f.env, timeoutMs: 20_000 });
            const frames = result.stdout.toString().split(/\r?\n/).flatMap(line => line.startsWith('{') ? [json(line)] : []);
            assert.notEqual(result.exitCode, 0, 'A mixed component installation was admitted');
            assert.match(result.stderr.toString(), componentError);
            assert(!frames.some(frame => frame.type === 'ready' || frame.type === 'tool_execution_start'), 'A mixed pair reached the host');
            ctx.record(label, { mixed: mixed.pkgEvidence, exitCode: result.exitCode });
          } else await refuse(ctx, h, mixed, label, componentError);
          assert.deepEqual(fileInventory(control(h)), before, `${label} changed storage before refusing`);
          assert.deepEqual(f.gitState(`${label}-real-project`), stableGit);
        });
      } finally { if (existsSync(shadow)) rmSync(shadow, { recursive: true }); }
    }

    await controlCopy(h, 'interrupted-upgrade', async () => {
      // A real SQLite reservation interrupts the second commit. Its witnesses
      // belong to this copy, never to the untouched first-launch control pair.
      {
        using holder = new Database(objectPath(h), { readwrite: true, strict: true });
        holder.exec('BEGIN IMMEDIATE');
        try { await refuse(ctx, h, candidate, 'catalog-commit-interrupted', /SQLITE_BUSY|database (?:table )?is locked/i); }
        finally { holder.exec('ROLLBACK'); }
      }
      const pending = catalogFacts(h);
      assert.deepEqual([pending.stateVersion, pending.objectVersion, pending.hasIntent], [2, 0, true]);
      assert.deepEqual(pending.goals, oldCatalog.goals);
      assert.deepEqual(pending.full, oldCatalog.full);
      assert.deepEqual(ledger(h), oldLedger);
      assert.deepEqual(f.gitState('interrupted upgrade leaves real project unchanged'), stableGit);
      ctx.record('interrupted-upgrade-durable-state', pending);

      for (const fault of ['missing-upgrade-binding', 'invalid-upgrade-binding', 'replaced-catalog-identity'] as const) {
        const live = fault === 'replaced-catalog-identity' ? objectPath(h) : statePath(h);
        if (fault === 'replaced-catalog-identity') {
          {
            using db = new Database(live, { readwrite: true, strict: true });
            const result = db.query<{ busy: number }, []>('PRAGMA wal_checkpoint(TRUNCATE)').get();
            assert(result && result.busy === 0, 'Cannot reserve a stable copy of the old catalog');
          }
          const parked = join(f.dir, 'pending-catalog-original.db');
          assert(!['-wal', '-shm', '-journal'].some(suffix => existsSync(live + suffix)), 'Pending catalog has uncheckpointed recovery files');
          renameSync(live, parked);
          try {
            copyFileSync(parked, live);
            assert.equal(fileSha(live), fileSha(parked));
            await refuse(ctx, h, candidate, fault, bindingError);
            assert.equal(fileSha(live), fileSha(parked), 'Candidate wrote to the unbound replacement catalog');
          } finally { unlinkSync(live); renameSync(parked, live); }
        } else {
          // Keep both inodes: this refusal must identify the exact missing or damaged witness.
          const witness = (() => {
            using db = new Database(live, { readwrite: true, strict: true });
            const row = db.query<{ state_id: string; catalog_key: string; source_version: number }, []>(`SELECT * FROM ${pendingTable} WHERE id=1`).get();
            assert(row && row.source_version === 0 && row.state_id && row.catalog_key);
            if (fault === 'missing-upgrade-binding') db.run(`DELETE FROM ${pendingTable} WHERE id=1`);
            else db.run(`UPDATE ${pendingTable} SET state_id=? WHERE id=1`, [row.state_id + '-invalid']);
            return row;
          })();
          try {
            const before = fileInventory(control(h));
            await refuse(ctx, h, candidate, fault, bindingError);
            assert.deepEqual(fileInventory(control(h)), before, `${fault} was repaired or changed by a refusal`);
          } finally {
            using db = new Database(live, { readwrite: true, strict: true });
            if (fault === 'missing-upgrade-binding') db.run(`INSERT INTO ${pendingTable} VALUES (1,?,?,?)`,
              [witness.state_id, witness.catalog_key, witness.source_version]);
            else db.run(`UPDATE ${pendingTable} SET state_id=? WHERE id=1`, [witness.state_id]);
          }
        }
        assert.deepEqual(catalogFacts(h), pending);
      }

      launchWith(h, candidate);
      await h.run({
        Main: () => mainScript(h),
        async *VfsTeam() {
          const { cwd } = yield* h.route(team);
          assert.deepEqual(logicalTeam(h), oldTeam);
          assertFiles(f, 'interrupted upgrade recovered old view', string(cwd),
            { [basis]: 'original committed input\n', [deliveryPath]: delivered, [draft]: mountedDraft, [ignored]: null });
          const receipt = yield* run(board('resumed-coordinator-receipt', { action: 'delivery', key: oldDeliveryKey }));
          assert.deepEqual(receipt, historical.receipt);
        },
      });
      stopped(h);
      const recovered = catalogFacts(h);
      assert.deepEqual([recovered.stateVersion, recovered.objectVersion, recovered.application, recovered.hasIntent],
        [1, 1, { application_id: catalogId }, false]);
      assert.deepEqual(f.gitState('interrupted upgrade resumed without real changes'), stableGit);
      ctx.record('interrupted-upgrade-recovered', { team: logicalTeam(h), catalog: recovered });
    });

    // A successful restart must not conceal a broken first, uncontended upgrade.
    assert.deepEqual(catalogFacts(h), oldCatalog);
    assert.deepEqual(ledger(h), oldLedger);
    ctx.record('first-launch-predecessor', { stateVersion: oldCatalog.stateVersion, objectVersion: oldCatalog.objectVersion, team: oldTeam });
    launchWith(h, candidate);
    const savedHead = await healthyUpgrade(h, historical, head, original, expected);
    const upgraded = catalogFacts(h);
    assert.deepEqual([upgraded.stateVersion, upgraded.objectVersion, upgraded.application, upgraded.hasIntent],
      [1, 1, { application_id: catalogId }, false]);
    assert.deepEqual(upgraded.goals.map(row => object(row).format), [oldFormat]);
    const upgradedTeam = { ...oldTeam, head: savedHead };
    assert.deepEqual(logicalTeam(h), upgradedTeam);
    const retained = new Map(upgraded.full.map(row => [object(row).digest, row]));
    for (const old of oldCatalog.full) assert.deepEqual(retained.get(object(old).digest), old);
    const upgradedLedger = ledger(h);
    for (const key of ['workspace_baselines', 'workspace_team_deliveries', 'workspace_team_delivery_steps'] as const) {
      assert.deepEqual(upgradedLedger[key], oldLedger[key]);
    }
    assert.deepEqual(f.gitState('candidate recovery and private delta must not write real project'), stableGit);
    const row = (() => {
      using db = new Database(objectPath(h), { readonly: true, strict: true });
      const delta = db.query<Delta, [string]>('SELECT * FROM content_deltas WHERE digest=?').get(expected);
      assert(delta && delta.base_kind === 1 && delta.git_commit === head && delta.base_digest === original);
      assert.equal(delta.size, byteLength);
      assert.equal(delta.seal, reseal(delta));
      assert(!retained.has(expected), 'Candidate used a full CAS row in place of its actual delta');
      return delta;
    })();
    const ranges = Buffer.from(row.ranges);
    assert.equal(ranges.length, 49);
    assert.equal(ranges[0], 1);
    assert.equal(ranges.readBigUInt64LE(1), BigInt(patchOffset));
    assert.equal(ranges.readBigUInt64LE(9), 4096n);
    const fragment = ranges.toString('hex', 17, 49);
    assert.equal(fragment, sha256(patch));
    ctx.record('upgraded-delta-and-legacy-ledger', { team: upgradedTeam, row: { ...row, ranges: ranges.toString('hex') }, fragment,
      format: upgraded.stateVersion, application: upgraded.application, ledger: upgradedLedger });

    // Keep a real same-name file throughout the good and bad controlled opens.
    writeFileSync(sourceFile, decoy);
    await coldRead(h, candidate, expected, firstPage, 'healthy-cold-delta');
    const decoyGit = f.gitState('real decoy before old binary and malformed copies');
    const pristine = fileInventory(control(h));
    await refuse(ctx, h, previous, 'old-cannot-open-or-create-in-upgraded-project', legacyError, [team, 'NewOldTeam']);
    await refuseOldCollection(ctx, h, previous);
    assert.deepEqual(fileInventory(control(h)), pristine, 'Previous package modified the upgraded workspace before refusal');
    assert.deepEqual(f.gitState('old package cannot change upgraded project'), decoyGit);

    const gitObject = join(f.cwd, '.git', 'objects', row.git_oid.slice(0, 2), row.git_oid.slice(2));
    const variants: { label: string; mutate?: (db: Database) => void; reason: RegExp }[] = [
      { label: 'corrupt-off-range-fragment', mutate(db) {
        const value = Buffer.from(patch);
        value[0] = value[0]! ^ 1;
        assert.equal(db.run('UPDATE content_objects SET body=? WHERE digest=? AND full_kind=1', [value, fragment]).changes, 1);
      }, reason: /(?:fragment|blob).*(?:corrupt|digest|hash|mismatch)|(?:corrupt|digest|hash|mismatch).*(?:fragment|blob)/i },
      { label: 'missing-required-git-blob', reason: new RegExp(`Invalid or missing Git blob ${row.git_oid}`, 'i') },
      { label: 'missing-delta-source-binding', mutate(db) {
        assert.equal(db.run('DELETE FROM git_blob_sources WHERE digest=? AND oid=?', [row.base_digest, row.git_oid]).changes, 1);
      }, reason: new RegExp(`Missing or unexpected Conductor Git blob source ${row.git_oid} \\(${row.base_digest}\\)`, 'i') },
      { label: 'invalid-delta-source-binding', mutate(db) {
        const bad = { ...row, git_pin: '11111111-1111-4111-8111-111111111111' };
        assert.equal(db.run('UPDATE content_deltas SET git_pin=?,seal=? WHERE digest=?', [bad.git_pin, reseal(bad), row.digest]).changes, 1);
      }, reason: /Git delta protection|delta (?:base )?binding/i },
      { label: 'invalid-delta-range-boundary', mutate(db) {
        const bytes = Buffer.from(ranges);
        bytes.writeBigUInt64LE(BigInt(row.size), 1);
        const bad = { ...row, ranges: bytes };
        assert.equal(db.run('UPDATE content_deltas SET ranges=?,seal=? WHERE digest=?', [bad.ranges, reseal(bad), row.digest]).changes, 1);
      }, reason: /range bounds|invalid workspace content delta/i },
    ];
    for (const { label, mutate, reason } of variants) {
      await controlCopy(h, label, async () => {
        if (mutate) {
          using db = new Database(objectPath(h), { readwrite: true, strict: true });
          db.transaction(() => mutate(db)).immediate();
        }
        const badObjects = fileSha(objectPath(h));
        const before = ledger(h);
        const parked = join(f.dir, 'missing-source-loose-blob');
        if (!mutate) {
          assert.equal(f.git('rev-parse', `HEAD:${binary}`).trim(), row.git_oid);
          assert(lstatSync(gitObject).isFile(), 'The required Git blob must be a real loose fixture object');
          renameSync(gitObject, parked);
        }
        ctx.record(`${label}-injected`, { object: row.digest, base: row.base_digest, blob: row.git_oid, gitPin: row.git_pin, fragment,
          affectedRange: { start: patchOffset, length: 4096 }, badObjectCatalogSha256: badObjects, ...(mutate ? {} : { movedLooseBlobSha256: fileSha(parked) }) });
        const baselineSource = label === 'missing-required-git-blob' || label === 'missing-delta-source-binding';
        const preimage = /PREIMAGE_UNAVAILABLE|Cannot verify the durable preimage for src\/upgrade-payload\.bin/i;
        const expectedFailure = baselineSource ? reason : new RegExp(`${preimage.source}|${reason.source}`, 'i');
        let result: Awaited<ReturnType<typeof refuse>>;
        try {
          // Missing baseline bytes or their registration fail the earlier Git check.
          // The other cases must reach D1 validation before a coordinator is admitted.
          result = await refuse(ctx, h, candidate, label, expectedFailure);
        } finally { if (!mutate) renameSync(parked, gitObject); }
        assert.match(result.refusal, new RegExp(`src[/\\\\]upgrade-payload\\.bin|${row.digest}|${row.base_digest}|${fragment}|${row.git_oid}`, 'i'));
        ctx.record(`${label}-gate`, { stage: baselineSource ? 'baseline-git' : 'durable-delta', diagnostic: result.refusal });
        assert(!result.transcript.includes('UPGRADE_PAYLOAD '), 'Malformed data was reported as a successful read');
        assert(!result.transcript.includes(decoy.trim()), 'Malformed data fell back to the real worktree decoy');
        assert.equal(fileSha(objectPath(h)), badObjects, 'Refusal repaired or changed the malformed catalog');
        assert.deepEqual(ledger(h), before, 'Failed open published a version or changed a confirmed receipt');
        assert.deepEqual(f.gitState(`${label}-real-project`), decoyGit);
        assert.equal(readFileSync(sourceFile, 'utf8'), decoy);
      }, ctx);
    }
    assert.deepEqual(fileInventory(control(h)), pristine);
    await coldRead(h, candidate, expected, firstPage, 'healthy-after-negative-copies');
    assert.deepEqual(f.gitState('all T-A16 scenarios preserve real worktree and Git'), decoyGit);
    assert.deepEqual(logicalTeam(h), upgradedTeam);
    ctx.record('upgrade-final-check', { healthy: logicalTeam(h), previous: oldTeam, digest: expected, firstPage, byteLength,
      rejectedCopies: variants.map(variant => variant.label), installedPackageSha256: proof.archiveSha256 });
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try { await h.dispose(); }
    catch (cleanup) {
      if (failure === undefined) throw cleanup;
      throw new AggregateError([failure, cleanup], `${failure}\nFixture cleanup also failed: ${cleanup}`);
    }
  }
}
