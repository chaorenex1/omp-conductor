import { strict as assert } from 'node:assert';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Database } from 'bun:sqlite';
import { isolateDaemonForSmokeTest } from '@oh-my-pi/pi-coding-agent/daemon/client';
import type { AgentRef } from '@oh-my-pi/pi-coding-agent/registry/agent-registry';
import { SessionManager } from '@oh-my-pi/pi-coding-agent/session/session-manager';
import { createPersistedSubagentReviverFactory, revivePersistedSubagent,
  type PersistedReviveSpec, type PersistedSubagentReviveContext } from '@oh-my-pi/pi-coding-agent/task/persisted-revive';
import { Driver, Evidence, Fixture, read, rpc, shell, terminal, x, type Json } from './p0-driver.ts';
import { board as inspectBoard, dispatch, execution, finished, handoff, launch, marked, native, object, project,
  reportOnly, run, savedBoard, scripted, snapshot as snapshotBoard, wait } from './p1-live-driver.ts';
import { assertWireAccess } from './p1-live-wire.ts';

export const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const controlFile = (f: Fixture) => join(f.cwd, '.omp', 'conductor', 'state.db');
const privateControl = (f: Fixture) => join(f.dir, '.omp', 'conductor');
const prompt = 'P0-fixture-command: inspect the packaged launcher fixture.';

function snapshot(root: string): Record<string, string> | null {
  if (!existsSync(root)) return null;
  const entries: Record<string, string> = {};
  function visit(dir: string, prefix: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const key = prefix + entry.name;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        entries[`${key}/`] = 'directory';
        visit(path, `${key}/`);
      } else {
        assert(entry.isFile(), `Non-regular fixture entry ${key}`);
        entries[key] = sha256(readFileSync(path));
      }
    }
  }
  visit(root, '');
  return entries;
}

type SnapshotTree = Record<string, string> | null;
type FixtureSnapshots = { checkout: SnapshotTree; privateControl: SnapshotTree };
function fixtureSnapshots(f: Fixture): FixtureSnapshots {
  return { checkout: snapshot(f.cwd), privateControl: snapshot(privateControl(f)) };
}

function preserveSnapshots(f: Fixture, label: string, before: FixtureSnapshots) {
  const after = fixtureSnapshots(f);
  for (const [scope, files] of Object.entries(before)) f.evidence.snapshot('files', { label: 'before', scope, files });
  for (const [scope, files] of Object.entries(after)) f.evidence.snapshot('files', { label, scope, files });
  assert.deepEqual(after, before, `${label} changed project or private Conductor state`);
}

async function withFixture(root: string, name: string, mode: Evidence['mode'], launcher: string | undefined,
  run: (f: Fixture) => Promise<void>, config: NonNullable<ConstructorParameters<typeof Fixture>[1]> = {}) {
  const evidence = new Evidence(root, name, mode, launcher);
  console.log(`Package ${name} ${mode}: ${evidence.dir}`);
  try {
    const fixture = new Fixture(evidence, { isolated: mode === 'isolated', ...config });
    try { await run(fixture); }
    finally { fixture.clean(); }
    evidence.saveStatus('observed');
  } catch (error) {
    evidence.saveStatus('failed', error instanceof Error ? error.stack : String(error));
    throw error;
  }
}

export function refused(root: string, name: string, mode: Evidence['mode'], launcher: string,
  reason: RegExp, setup?: (f: Fixture) => void) {
  return withFixture(root, name, mode, launcher, async f => {
    setup?.(f);
    const before = fixtureSnapshots(f);
    const beforeGit = f.gitState('before-refusal');
    const proc = Bun.spawn([...f.args(), '--mode', 'rpc'], { cwd: f.cwd, env: f.env,
      stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', signal: AbortSignal.timeout(30_000) });
    const [exit, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    f.evidence.note('startup-result', { exit, signal: proc.signalCode, stdout, stderr });
    preserveSnapshots(f, 'after-refusal', before);
    assert.deepEqual(f.gitState('after-refusal'), beforeGit);
    assert.equal(proc.signalCode, null, 'The launcher must refuse without a signal or timeout');
    assert(exit > 0, 'The installed launcher accepted invalid inputs');
    assert.doesNotMatch(stdout, /"type"\s*:\s*"(?:ready|tool_execution_start)"/, 'The host admitted a session before refusing');
    assert.match(stderr + '\n' + stdout, reason, 'The launcher did not report the expected refusal');
  });
}

function data(f: Fixture, format?: number, snapshot?: string) {
  const file = controlFile(f);
  mkdirSync(dirname(file), { recursive: true });
  using db = new Database(file);
  if (format === undefined) {
    db.exec('CREATE TABLE future_goals (payload TEXT NOT NULL)');
    db.run('INSERT INTO future_goals VALUES (?)', ['unknown format must not be changed']);
    return;
  }
  assert(snapshot !== undefined);
  db.exec('CREATE TABLE goals (id INTEGER PRIMARY KEY, format INTEGER NOT NULL, snapshot TEXT NOT NULL)');
  db.run('INSERT INTO goals (format, snapshot) VALUES (?, ?)', [format, snapshot]);
}

const goal = 'Archived legacy package fixture';
const board = { goal, paused: false, closed: false, decisions: [], tickets: [] };

function retiredGoal(f: Fixture, verification: boolean) {
  const { dev, ino, birthtimeNs } = statSync(f.cwd, { bigint: true });
  const rootIdentity = process.platform === 'win32' ? `${dev}:${ino}` : `${dev}:${ino}:${birthtimeNs}`;
  // These are historical disk markers, not launcher settings.
  data(f, 2, JSON.stringify({ board: { ...board, workspace: { protocol: 1, goalId: randomUUID(), runEpoch: 0,
    goalRev: 0, mode: f.evidence.mode, root: f.cwd, rootIdentity, ...(verification ? { phase: 'P1' } : {}) } } }));
}

export async function compatibility(root: string, mode: Evidence['mode'], launcher: string) {
  await refused(root, 'unknown-schema', mode, launcher, /Unknown conductor control database schema/i, data);
  await refused(root, 'unknown-format', mode, launcher, /(?:Unsupported conductor state format|不支持的协调器状态格式)[：:]\s*99/i,
    f => data(f, 99, '{}'));
  await refused(root, 'unknown-workspace-protocol', mode, launcher, /Invalid or unsupported conductor workspace protocol/i,
    f => data(f, 5, JSON.stringify({ board: { ...board, workspace: { protocol: 99 } } })));
  await refused(root, 'legacy-in-progress', mode, launcher, /Close the existing legacy goal with its original protocol first/i,
    f => data(f, 1, JSON.stringify({ board })));
  const retired = /The existing workspace goal uses a retired preview or verification protocol\. Complete it with its original launcher before starting a new goal\./;
  await refused(root, 'preview-in-progress', mode, launcher, retired, f => retiredGoal(f, false));
  await refused(root, 'verification-in-progress', mode, launcher, retired, f => retiredGoal(f, true));
  await legacyArchive(root, mode, launcher);
}

async function legacyArchive(root: string, mode: Evidence['mode'], launcher: string) {
  await withFixture(root, 'legacy-archive', mode, launcher, async f => {
    const project = `native-${randomUUID()}`;
    const repo = join(privateControl(f), 'native', project, 'versions.git');
    mkdirSync(dirname(repo), { recursive: true });
    f.git('clone', '-q', '--bare', '--no-hardlinks', '--', f.cwd, repo);
    writeFileSync(join(dirname(repo), 'source'), f.cwd);
    const commit = f.git('rev-parse', 'HEAD').trim();
    f.git(`--git-dir=${repo}`, 'update-ref', `refs/conductor/versions/${commit}`, commit);
    const archive = JSON.stringify({ board: { ...board, closed: true, native: {
      backend: 'native', project, main: commit, branch: 'real-fixture', head: commit, published: commit, root: f.cwd, repo,
    } } });
    data(f, 1, archive);
    const destination = join(f.dir, 'export');
    mkdirSync(destination);
    const before = f.gitState('before-archive');
    const privateBefore = snapshot(dirname(repo));
    const paths = f.git('-c', 'core.quotepath=false', 'ls-tree', '-r', '-z', '--name-only', commit).slice(0, -1).split('\0');
    // Legacy commands intentionally reject RPC. Drive the real terminal in both profiles.
    const stopDaemon = await isolateDaemonForSmokeTest();
    f.env.OMP_DAEMON_DIR = process.env.OMP_DAEMON_DIR!;
    const prompts = join(dirname(launcher), '..', 'prompts');
    const packaged = (path: string) => readFileSync(join(prompts, path), 'utf8').trim().replaceAll('\r\n', '\n');
    const main = packaged('main.md');
    const sections = [main.split(/^@\.\//m)[0]!.trim(),
      ...Array.from(main.matchAll(/^@\.\/(.+\.md)\s*$/gm), match => packaged(match[1]!))];
    const driver = new Driver(f, ({ actor, index, wire }) => {
      assert.equal(actor, 'Main');
      assert.equal(index, 0);
      const sent = wire.instructions.join('\n').replaceAll('\r\n', '\n');
      for (const section of sections) {
        assert(section && sent.includes(section), `Missing packaged Main instructions: ${section.slice(0, 60)}`);
        assert.equal(sent.indexOf(section), sent.lastIndexOf(section), 'Main received duplicate shared instructions');
      }
      return undefined;
    });
    try {
      await terminal(driver, prompt, false, async (send, painted) => {
        await painted('main settled before inspecting history', 'P0 finished Main');
        send('/team-history\r');
        await painted('original archive', `#1 ${commit} · ${goal}`, true);
        send(`/export-team --goal=1 ${destination}\r`);
        await painted('export confirmation', `Exported ${paths.length} files from the verified Git tree.`, true);
      }, { cols: 200, rows: 42 });
    } finally {
      driver.stop();
      await stopDaemon();
    }
    assert.deepEqual(readdirSync(destination, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).length,
      paths.length, 'The installed archive command exported extra or missing files');
    for (const path of paths) assert.equal(readFileSync(join(destination, path), 'utf8'), f.git('show', `${commit}:${path}`));
    using db = new Database(controlFile(f), { readonly: true });
    assert.deepEqual(db.query('SELECT id, format, snapshot FROM goals').all(), [{ id: 1, format: 1, snapshot: archive }]);
    assert.deepEqual(f.gitState('after-archive'), before);
    assert.deepEqual(snapshot(dirname(repo)), privateBefore);
    f.evidence.snapshot('files', { label: 'legacy-export', files: snapshot(destination) });
  });
}

export function nativeColdRevival(root: string, mode: Evidence['mode'], launcher?: string) {
  return withFixture(root, 'native-cold-revival', mode, launcher, async f => {
    const originalUser = '  P0-fixture-command: Inspect the disposable project.  ';
    const marker = 'Shared marker: inspect only.';
    const request = 'Inspect the real mounted project and hand off a report.';
    const coordinator = 'TranscriptLead', expert = 'TranscriptExpert';
    const before = f.gitState('before-native-cold-revival');
    const driver: Driver = scripted(f, {
      async *Main() {
        yield* native(launch(coordinator, 'Coordinate the disposable project.'));
        await finished(driver, 'Coordinator');
        yield* native(wait('transcript-coordinator-stopped'));
      },
      async *Coordinator() {
        const actualRoot = yield* native(marked(shell('git rev-parse --show-toplevel'), 'coordinator-real-root'));
        assert(actualRoot.includes(f.cwd.replaceAll('\\', '/')));
        yield* native(dispatch('transcript-expert-dispatch', [{ actor: 'A', name: expert, task: request }], marker));
        await finished(driver, 'A');
        yield* native(wait('transcript-expert-stopped'));
        const current = yield* snapshotBoard(f, inspectBoard('native-before-cold-revival'));
        assert.equal(object(current.workspace).mode, mode);
        assert.deepEqual(current.tickets, []);
        assert.equal(execution(current, expert).status, 'done');
      },
      async *A() {
        assert.match(yield* native(marked(read(x), 'transcript-mounted-read')), /request=old\nresponse=old/);
        assert.equal((yield* run(project('view'))).original, originalUser);
        reportOnly(yield* run(handoff('inspect-transcript', 'submit')));
      },
    }, turn => {
      if (turn.index !== 0) return;
      assertWireAccess(f, turn);
      if (turn.actor === 'A') {
        assert(turn.text.includes(`P0Actor_A: ${request}`));
        assert(turn.wire.instructions.join('\n').includes(marker));
      }
    });
    try { await rpc(driver, originalUser); } finally { driver.stop(); }
    const stopped = savedBoard(f);
    assert.equal(stopped.goal, originalUser);
    assert.deepEqual(stopped.tickets, []);
    const saved = readdirSync(f.profile, { recursive: true, encoding: 'utf8' });
    const hubReviver = createPersistedSubagentReviverFactory({ session: {} } as PersistedSubagentReviveContext);
    for (const [leaf, actor, taskDepth] of [[coordinator, 'Coordinator', 1], [expert, 'A', 2]] as const) {
      const file = saved.find(path => path.endsWith(`${leaf}.jsonl`));
      assert(file, `No saved transcript for ${leaf}`);
      const sessionFile = join(f.profile, file);
      const contract = await SessionManager.peekSessionInit(sessionFile);
      assert.equal(contract?.init, null);
      assert(readFileSync(sessionFile, 'utf8').includes(`P0 finished ${actor}`));
      const ref = { id: leaf, sessionFile } as AgentRef;
      assert.equal(await hubReviver(ref), undefined);
      await assert.rejects(revivePersistedSubagent({ id: leaf, sessionFile, taskDepth } as PersistedReviveSpec, ref),
        /has no persisted session contract/);
      f.evidence.note('cold-native-revival-refused', { leaf, actor, taskDepth });
    }

    const resume = scripted(f, {
      async *Main() {
        yield* native(launch('ResumeTranscript', 'Resume the goal through a newly admitted coordinator.'));
        const completed = yield* native(wait('resumed-coordinator-stopped'));
        assert(resume.completed.has('Coordinator'), `Native coordinator did not resume: ${completed}`);
      },
      async *Coordinator() {
        assert.equal((yield* run(project('view'))).original, originalUser);
        const current = yield* snapshotBoard(f, inspectBoard('native-after-cold-restart'));
        assert.equal(object(current.workspace).goalId, object(stopped.workspace).goalId);
        assert.equal(execution(current, expert).status, 'done');
        assert.deepEqual(current.tickets, []);
      },
    });
    try { await rpc(resume, 'P0-fixture-command: Resume the unfinished goal.'); }
    finally { resume.stop(); }
    assert(!resume.entered.has('A'), 'Restart silently redispatched the original expert');
    assert.deepEqual(f.gitState('after-native-cold-restart'), before);
  }, { workerThreads: mode === 'isolated' ? 1 : 0, dirty: false, persistent: true });
}

export function nativeGoalRollover(root: string, mode: Evidence['mode'], launcher?: string) {
  return withFixture(root, 'native-goal-rollover', mode, launcher, async f => {
    const firstInput = 'P0-fixture-command: Complete the original goal without any Git change.';
    const secondInput = '  P0-fixture-command: Begin a different goal after the original run.  ';
    const start = launch('RolloverLead', 'Manage the current goal without changing Git.');
    const before = f.gitState('before-native-goal-rollover');
    const first = scripted(f, {
      async *Main() {
        yield* native(start);
        await finished(first, 'Coordinator');
        yield* native(wait('first-coordinator-stopped'));
      },
      async *Coordinator() {
        yield* run(project('create', { text: firstInput, source: 'startup' }));
        yield* run(project('complete', { revision: 1 }));
        assert.equal((yield* snapshotBoard(f, inspectBoard('completed-current-version'))).closed, false);
      },
    });
    try { await rpc(first, firstInput); } finally { first.stop(); }
    const completed = savedBoard(f);
    const oldWorkspace = object(completed.workspace);
    assert.equal(completed.closed, true);
    assert.equal(oldWorkspace.coordinator, undefined);
    assert.equal(completed.goal, firstInput);

    let successor: Json;
    const second = scripted(f, {
      async *Main() {
        yield* native(start);
        await finished(second, 'Coordinator');
        yield* native(wait('second-coordinator-stopped'));
      },
      async *Coordinator() {
        assert.equal((yield* run(project('view'))).original, secondInput);
        successor = yield* snapshotBoard(f, inspectBoard('successor-goal'));
      },
    });
    try { await rpc(second, secondInput); } finally { second.stop(); }
    const saved = savedBoard(f);
    assert.equal(saved.goal, secondInput);
    assert.notEqual(object(saved.workspace).goalId, oldWorkspace.goalId);
    assert.equal(object(saved.workspace).goalId, object(successor!.workspace).goalId);
    assert.equal(saved.closed, false);
    assert.deepEqual(f.gitState('after-native-goal-rollover'), before);
  }, { dirty: false });
}
