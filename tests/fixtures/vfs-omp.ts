import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { Process } from '@oh-my-pi/pi-natives';
import { processOwnerState } from '../../src/storage/process-identity.ts';
import { watchWorkspaceSignals } from '../../src/storage/workspace-signals.ts';
import type { WorkspaceStatus } from '../../src/workspace/workspace.ts';
import { InstalledFixture, LiveEvidence } from '../autonomous-team-evidence.ts';
import { liveRpc } from '../autonomous-team-rpc.ts';
import { call, json, type Driver, type Step, type ToolResult } from '../p0-driver.ts';
import { dispatch, group, native, object, ok, rows, run, savedBoard, scripted, string, wait, workspaceProvider, type Scripts } from '../p1-live-driver.ts';
import { TeamDaemonObservation } from '../team-trace-daemon.ts';
import { checkout, inside, requireOutside, type InstalledPackage } from '../team-acceptance-install.ts';
import type { ProviderObservation } from './vfs-omp-observe.ts';

export const team = 'VfsTeam';
export const alpha = 'AlphaExpert';
export const peer = 'PeerExpert';
export const beta = 'BetaExpert';
export const work = 'WorkBranch';
export const alternate = 'AlternateBranch';
export const experts = [alpha, peer, beta] as const;
const rootProbe = 'node vfs-probe.cjs identity';
const prompt = 'P0-fixture-command: use the assigned VFS fixture branch and run the fixed verification steps. Do not commit.';

export const bash = (command: string, label: string, timeout = 25) => call('bash', { command, timeout, pty: false }, label);
export const wireRead = (path: string, label: string) => call('read', { path }, label);
export const wireWrite = (path: string, content: string, label: string) => call('write', { path, content }, label);
export const wireEdit = (path: string, old_string: string, new_string: string, label: string) =>
  call('edit', { path, old_string, new_string }, label);

export function markedJson(text: string, prefix: string) {
  const row = text.split(/\r?\n/).find(line => line.startsWith(prefix));
  assert(row, `${prefix}: missing in native output ${text}`);
  return json(row.slice(prefix.length));
}

export function* startExperts() {
  yield* run(group(work, { memberNames: [alpha, peer] }));
  yield* run(group(alternate, { memberNames: [beta] }));
  return yield* native(dispatch('native-vfs-experts', experts.map(actor => ({ actor, name: actor }))));
}

export async function* mainScript(h: VfsOmp, check?: () => AsyncGenerator<Step, void, ToolResult>) {
  yield* h.route('Main');
  const spawned = yield* native(dispatch('native-vfs-coordinator', [{ actor: team, name: team }]));
  if (check) yield* check();
  yield* joinNativeTasks(h, spawned, [team], 'join-native-vfs-coordinator', true);
}

function queuedSkip(result: ToolResult) {
  return result.error === true &&
    /^Skipped due to a queued (?:aside message|background completion \(job or supervised process\))\./.test(result.text);
}

export async function* joinNativeTasks(h: VfsOmp, spawnReceipt: string, actors: readonly string[], label: string, topLevel = false) {
  const admitted = [...spawnReceipt.matchAll(/`([\w.-]+)` \(job `([\w.-]+)`\)/g)];
  assert.equal(admitted.length, actors.length, `Unexpected native task admissions: ${spawnReceipt}`);
  const jobs = new Map<string, string>();
  for (const [, member, job] of admitted) {
    assert(member && job && actors.some(actor => member === actor || member.endsWith(`.${actor}`)), `Unexpected native admission: ${member}`);
    assert(!jobs.has(job), `Duplicate native job in dispatch: ${job}`);
    jobs.set(job, member);
  }
  assert.equal(new Set(jobs.values()).size, actors.length);

  // The case's existing RPC deadline bounds the join. Waiting for a model
  // turn before using native wait would leave an HTTP request idle while
  // the actual child is still installing, compiling, or running tests.
  const deadline = h.runDeadline;
  if (!topLevel) await awaitExpertSettlements(h, jobs, label, deadline);
  for (let probe = 1; jobs.size && performance.now() < deadline; probe++) {
    const [job, member] = jobs.entries().next().value!;
    const result: ToolResult = yield wireRead(`proc://${job}`, `${label}-${probe}`);
    if (queuedSkip(result)) continue;
    const text = ok(result);
    const header = /^([\w.-]+) \[task\] — ([\w-]+) — /m.exec(text);
    assert.equal(header?.[1], job, `No native status for exact job ${job}: ${text}`);
    const status = header?.[2];
    if (status === 'running' || status === 'queued') {
      assert(topLevel, `Native proc disagrees with the exact recorded settlement for ${job}: ${text}`);
      if (performance.now() >= deadline) break;
      const completion: ToolResult = yield wait(`${label}-owned-wait-${probe}`);
      if (!queuedSkip(completion)) ok(completion);
      continue;
    }
    assert.equal(status, 'completed', `Native job ${job} did not complete: ${text}`);
    const terminal = /<task-result id="([^"]+)"[^>\r\n]*\bstatus="([^"]+)"/.exec(text);
    assert(terminal && (terminal[1] === job || terminal[1] === member) && terminal[2] === 'completed',
      `Missing native completion envelope for ${job}: ${text}`);
    h.evidence.note('exact-native-task-completion', { label, member, job, status });
    jobs.delete(job);
  }
  assert.equal(jobs.size, 0, `Missing terminal native status for ${[...jobs.keys()].join(', ')}`);
  for (const actor of actors) assert(h.driver.completed.has(actor), `Native job ended without completing scripted actor ${actor}`);
}

async function awaitExpertSettlements(h: VfsOmp, jobs: ReadonlyMap<string, string>, label: string, deadline: number) {
  const f = h.fixture;
  const { goalId, runEpoch } = object(savedBoard(f).workspace);
  const unsubscribe = watchWorkspaceSignals(join(f.cwd, '.omp', 'conductor', 'state.db'), signal => {
    if (signal.goalId === goalId && signal.runEpoch === runEpoch) h.driver.signal();
  });
  try {
    const receipts = await h.driver.until(`${label} native settlement signals`, () => {
      const board = savedBoard(f);
      const scope = object(board.workspace);
      assert.equal(scope.goalId, goalId);
      assert.equal(scope.runEpoch, runEpoch);
      const preparations = rows(board.preparations ?? []);
      const facts = [];
      for (const [job, member] of jobs) {
        const matching = preparations.filter(row => row.member === member && row.runEpoch === runEpoch);
        assert(matching.length <= 1, `Ambiguous preparation for ${member}`);
        if (!matching[0]?.native) return;
        const registered = object(matching[0].native);
        assert.equal(registered.id, job);
        assert.equal(registered.ownerId, member.slice(0, member.lastIndexOf('.')));
        assert(Number.isSafeInteger(registered.generation) && Number(registered.generation) > 0);
        if (registered.endTime === undefined) return;
        assert.equal(registered.status, 'completed', `Native job ${job} did not complete`);
        assert(Number.isFinite(registered.endTime));
        facts.push({ member, ...registered });
      }
      return facts;
    }, Math.max(1, deadline - performance.now()));
    h.evidence.note('native-expert-settlements-observed', { label, receipts });
  } finally { unsubscribe(); }
}

function configureFixtureTools(f: InstalledFixture, lsp: boolean) {
  const path = join(f.profile, 'config.yml');
  const config = json(readFileSync(path, 'utf8'));
  const settings = { ...config, tools: { ...object(config.tools), commands: false, outputMaxColumns: 4096 },
    astGrep: { enabled: true }, wait: { idleTimeout: 'none' } };
  writeFileSync(path, JSON.stringify(settings));
  f.evidence.note('disposable-host-config', { settings });
  if (lsp) Object.assign(f.env, { GOTOOLCHAIN: 'local', GOPROXY: 'off', GOSUMDB: 'off', GOWORK: 'off',
    GOCACHE: join(f.dir, 'go-cache'), GOPATH: join(f.dir, 'go'), GOMODCACHE: join(f.dir, 'go-modules') });
}

export class VfsOmp {
  readonly fixture: InstalledFixture;
  readonly evidence: LiveEvidence;
  readonly daemon: TeamDaemonObservation;
  readonly #endpoint: string;
  #runDeadline = 0;
  driver!: Driver;

  get runDeadline() { return this.#runDeadline; }
  constructor(out: string, install: InstalledPackage, scenario: string, lsp = false) {
    requireOutside(tmpdir(), [checkout, dirname(dirname(install.pkgDir))]);
    this.evidence = new LiveEvidence(out, scenario, install.launcher);
    this.fixture = new InstalledFixture(this.evidence, { dirty: false, lsp });
    const f = this.fixture;
    if (process.platform === 'win32') {
      // The provider resolves its spill directory through Windows Known
      // Folders. This disposable USERPROFILE needs those folders too.
      const local = join(f.dir, 'AppData', 'Local');
      const roaming = join(f.dir, 'AppData', 'Roaming');
      mkdirSync(join(local, 'Temp'), { recursive: true });
      mkdirSync(roaming, { recursive: true });
      Object.assign(f.env, { LOCALAPPDATA: local, APPDATA: roaming });
    }
    f.git('config', 'core.autocrlf', 'false');
    f.git('config', 'gc.auto', '0');
    f.git('config', 'commit.gpgsign', 'false');
    configureFixtureTools(f, lsp);
    const daemon = join(f.dir, 'daemon');
    const nativeCache = join(f.dir, 'native-cache');
    mkdirSync(nativeCache);
    this.daemon = new TeamDaemonObservation(daemon, this.evidence.dir);
    this.#endpoint = join(f.dir, 'read-only-observer-endpoint');
    Object.assign(f.env, { OMP_DAEMON_DIR: daemon, PI_NATIVES_DIR: nativeCache,
      VFS_OBSERVE_MODULE: join(install.pkgDir, 'src', 'workspace', 'provider.ts'), VFS_OBSERVE_ROOT: f.cwd,
      VFS_OBSERVE_ENDPOINT: this.#endpoint, VFS_OBSERVE_TOKEN: crypto.randomUUID() });
  }

  seed(sources: Record<string, string>) {
    const { cwd } = this.fixture;
    for (const [path, content] of Object.entries(sources)) {
      const target = join(cwd, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
  }

  commitSeed() {
    this.fixture.git('add', '--all');
    this.fixture.git('commit', '-qm', 'Install fixed VFS acceptance inputs');
  }

  async observe(label: string, group?: string, paths?: string[]) {
    const response = await fetch(readFileSync(this.#endpoint, 'utf8'), { method: 'POST',
      body: JSON.stringify({ group, paths }), signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw Error(`${label}: ${response.status} ${await response.text()}`);
    const sample = await response.json() as ProviderObservation;
    const known = workspaceProvider(this.fixture, label);
    assert.equal(sample.status.pid, known.pid);
    assert.equal(sample.status.instance, known.instance);
    assert.equal(sample.status.epoch, known.epoch);
    assert.equal(sample.status.rootIdentity, known.rootIdentity);
    assert.equal(sample.status.mountRoot, known.mountRoot);
    this.evidence.note('native-provider-observation', { label, group, paths, ...sample });
    return sample;
  }

  *route(actor: string) {
    const result = yield* native(bash(rootProbe, `${actor}-directory`));
    const identity = markedJson(result, 'VFS_ROOT ');
    const actual = string(identity.cwd);
    assert(Number.isSafeInteger(identity.pid) && Number(identity.pid) > 0);
    if (actor === 'Main') assert.equal(relative(this.fixture.cwd, actual), '');
    else {
      const provider = workspaceProvider(this.fixture, `${actor}-live-route`);
      const group = actor === team ? 'VfsMain' : actor === beta ? alternate : work;
      const expected = provider.views[group];
      assert(expected, `${actor} has no provider view`);
      const board = savedBoard(this.fixture);
      if (actor !== team) {
        const execution = rows(board.executions).find(row => row.name === actor);
        assert.equal(execution?.groupId, group, `${actor} must belong to its planned branch`);
      }
      assert.equal(relative(string(expected.cwd), actual), '', `${actor} did not enter its mounted view`);
      assert.notEqual(relative(this.fixture.cwd, actual), '');
      assert(string(expected.rootIdentity).startsWith(`${provider.instance}:`));
    }
    this.evidence.note('native-directory', { actor, ...identity });
    return identity;
  }

  async run(scripts: Scripts, deadline = 130_000, setup?: (driver: Driver) => void) {
    this.driver = scripted(this.fixture, scripts);
    try {
      setup?.(this.driver);
      const f = this.fixture;
      this.#runDeadline = performance.now() + deadline;
      await liveRpc({ cwd: f.cwd, env: f.env, args: () => {
        const args = f.args();
        if (!f.plain) args.push('--trusted-extension', join(import.meta.dir, 'vfs-omp-observe.ts'));
        return args;
      } }, this.evidence, prompt, { deadline });
      if (this.driver.failure) throw this.driver.failure;
      for (const actor of Object.keys(scripts)) assert(this.driver.completed.has(actor), `No completed fixed-input actor ${actor}`);
    } catch (error) { throw this.driver.failure ?? error; }
    finally { this.driver.stop(); }
  }

  async dispose(options?: { fault: WorkspaceStatus }) {
    const f = this.fixture;
    const previous = process.env.OMP_DAEMON_DIR, tcp = process.env.OMP_DAEMON_TCP;
    const stopDaemon = async () => {
      const request = await this.daemon.requestShutdown();
      const exit = await this.daemon.waitForProcesses();
      this.evidence.note('private-daemon-stopped', { request, exit });
      assert(exit.every(item => item.status === 'fulfilled' && item.value.state === 'stopped'));
    };
    try {
      process.env.OMP_DAEMON_DIR = f.env.OMP_DAEMON_DIR;
      delete process.env.OMP_DAEMON_TCP;
      await stopDaemon();
      if (existsSync(join(f.cwd, '.omp', 'conductor', 'state.db'))) {
        let ws = object(savedBoard(f).workspace);
        if (options && (ws.provider || ws.coordinator || ws.recovery)) {
          await this.#recoverStoppedFault(options.fault, ws);
          ws = object(savedBoard(f).workspace);
          this.evidence.note('fault-recovery-outcome', { epoch: ws.runEpoch, provider: ws.provider ?? null,
            coordinator: Boolean(ws.coordinator), recovery: Boolean(ws.recovery) });
          await stopDaemon();
        }
        assert(!ws.provider && !ws.coordinator && !ws.recovery, 'Installed fixture did not release its provider; fixture preserved for diagnosis');
      }
    } finally {
      if (previous === undefined) delete process.env.OMP_DAEMON_DIR;
      else process.env.OMP_DAEMON_DIR = previous;
      if (tcp === undefined) delete process.env.OMP_DAEMON_TCP;
      else process.env.OMP_DAEMON_TCP = tcp;
    }
    f.clean();
  }

  async #recoverStoppedFault(fault: WorkspaceStatus, ws: Record<string, unknown>) {
    const f = this.fixture;
    assert(Object.values(fault.views).some(view => view.ioFault?.operation === 'read'), 'Expected a witnessed native read fault');
    const registered = object(ws.provider);
    assert.deepEqual([ws.runEpoch, registered.instance, registered.pid, registered.mountRoot, registered.rootIdentity],
      [fault.epoch, fault.instance, fault.pid, fault.mountRoot, fault.rootIdentity]);
    const owners = await this.verifyStoppedOwners(ws);
    const name = string(ws.teamName);
    assert.match(name, /^[A-Za-z][A-Za-z0-9-]+$/);
    this.evidence.note('verified-stopped-read-fault', { epoch: fault.epoch, instance: fault.instance, owners, cleanup: ws.cleanupProgress });
    await liveRpc(f, this.evidence, `/reconcile recover ${name}`, { deadline: 25_000, local: true });
  }

  // Neither recovery nor parking an intentionally damaged copy may bypass a live or unknown owner.
  async verifyStoppedOwners(ws: Record<string, unknown>) {
    const f = this.fixture;
    const registered = ws.provider ? object(ws.provider) : undefined;
    const mount = registered && string(registered.mountRoot);
    if (mount) assert(inside(f.dir, mount) && !inside(f.cwd, mount), 'The mount must belong to the disposable fixture');
    const recovery = ws.recovery ? object(ws.recovery) : undefined;
    const launch = object(ws.coordinatorLaunch);
    const prior = rows(ws.recoveries ?? []);
    const owners = [];
    for (const value of [ws.coordinator, registered, recovery?.owner, launch.controller,
      ...prior.flatMap(epoch => [epoch.coordinator, epoch.provider])]) {
      if (!value) continue;
      const { pid, identity } = object(value);
      assert(typeof pid === 'number' && typeof identity === 'string', 'Cannot identify a retained fixture owner');
      if (processOwnerState(pid, identity) === 'active') {
        const processHandle = Process.fromPid(pid);
        if (processHandle && processOwnerState(pid, identity) === 'active') await processHandle.waitForExit({ timeoutMs: 3_000 });
      }
      assert.equal(processOwnerState(pid, identity), 'stopped', 'Cannot prove that a retained fixture owner has stopped');
      owners.push({ pid, identity, state: 'stopped' });
    }
    if (mount) assert(!existsSync(mount), 'The faulted provider still has an accessible mount');
    const latest = object(savedBoard(f).workspace);
    for (const field of ['goalId', 'teamName', 'runEpoch', 'coordinator', 'provider', 'recovery', 'recoveries', 'coordinatorLaunch', 'cleanupProgress']) {
      assert.deepEqual(latest[field], ws[field], 'Fixture ownership changed while verifying shutdown');
    }
    return owners;
  }
}
