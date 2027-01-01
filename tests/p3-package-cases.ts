import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Database } from 'bun:sqlite';
import { isolateDaemonForSmokeTest } from '@oh-my-pi/pi-coding-agent/daemon/client';
import { goalFormatColumn } from '../src/storage/control-db.ts';
import { Driver, Evidence, Fixture, mainPromptSections, rpc, terminal } from './p0-driver.ts';
import { sha256 } from './team-acceptance-install.ts';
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

async function withFixture(root: string, name: string, launcher: string, run: (f: Fixture) => void | Promise<void>) {
  const evidence = new Evidence(root, name, launcher);
  console.log(`Package ${name}: ${evidence.dir}`);
  try {
    const fixture = new Fixture(evidence);
    try { await run(fixture); }
    finally { fixture.clean(); }
    evidence.saveStatus('observed');
  } catch (error) {
    evidence.saveStatus('failed', error instanceof Error ? error.stack : String(error));
    throw error;
  }
}

export function refusedLaunch(root: string, name: string, launcher: string, reason: RegExp) {
  return withFixture(root, name, launcher, f => {
    f.env.OMP_DAEMON_DIR = join(f.dir, 'daemon');
    const beforeGit = f.gitState('before-refusal');
    const before = fixtureSnapshots(f);
    const beforeProfile = snapshot(f.profile);
    const [node, ...args] = f.args();
    const result = spawnSync(node, [...args, '--mode', 'rpc'], { cwd: f.cwd, env: f.env,
      stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 5_000, windowsHide: true });
    f.evidence.note('launcher-refusal', { exitCode: result.status, stdout: result.stdout, stderr: result.stderr });
    assert.ifError(result.error);
    assert(result.status !== null && result.status !== 0, 'The launcher did not exit with a startup error');
    assert.match(result.stderr, reason, 'The launcher did not report the expected component error');
    assert.equal(result.stdout.trim(), '', 'The rejected launcher entered RPC');
    preserveSnapshots(f, 'after-refusal', before);
    assert.deepEqual(f.gitState('after-refusal'), beforeGit);
    assert.deepEqual(snapshot(f.profile), beforeProfile, 'The rejected launcher changed the isolated profile');
    assert(!existsSync(f.env.OMP_DAEMON_DIR), 'The rejected launcher started a daemon');
  });
}

function refused(root: string, name: string, launcher: string, reason: RegExp, setup?: (f: Fixture) => void) {
  return withFixture(root, name, launcher, async f => {
    setup?.(f);
    const before = fixtureSnapshots(f);
    const beforeGit = f.gitState('before-refusal');
    f.env.OMP_DAEMON_DIR = join(f.dir, 'daemon');
    let answer = '';
    const driver = new Driver(f, ({ actor, index, text, previous }) => {
      assert.equal(actor, 'Main', 'The unavailable workspace must not admit a coordinator');
      answer += `${text}\n${previous?.text ?? ''}\n`;
      if (!index) return { name: 'task', args: { context: 'Test workspace availability.',
        tasks: [{ task: 'Inspect the repository.', solutionSpace: 'Read only.' }] } };
      if (index === 1) return { name: 'wait', args: {} };
      if (index === 2) return { name: 'read', args: { path: 'user.txt' }, label: 'after-refusal' };
    });
    try {
      await rpc(driver, prompt);
      assert.match(answer, reason, 'The team request did not report the expected refusal');
      assert.match(driver.need('after-refusal').text, /user-unstaged|initial/);
    } finally { driver.stop(); }
    preserveSnapshots(f, 'after-refusal', before);
    assert.deepEqual(f.gitState('after-refusal'), beforeGit);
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
    goalRev: 0, mode: verification ? 'isolated' : 'local', root: f.cwd, rootIdentity, ...(verification ? { phase: 'P1' } : {}) } } }));
}

export async function compatibility(root: string, launcher: string) {
  await refused(root, 'unknown-schema', launcher, /Unknown conductor control database schema/i, data);
  await refused(root, 'unknown-format', launcher, /(?:Unsupported conductor state format|不支持的协调器状态格式)[：:]\s*99/i,
    f => data(f, 99, '{}'));
  await refused(root, 'unknown-workspace-protocol', launcher, /Invalid or unsupported conductor workspace protocol/i,
    f => data(f, 5, JSON.stringify({ board: { ...board, workspace: { protocol: 99 } } })));
  await refused(root, 'legacy-in-progress', launcher, /Close the existing legacy goal with its original protocol first/i,
    f => data(f, 1, JSON.stringify({ board })));
  const retired = /The existing workspace goal uses a retired preview or verification protocol\. Complete it with its original launcher before starting a new goal\./;
  await refused(root, 'preview-in-progress', launcher, retired, f => retiredGoal(f, false));
  await refused(root, 'verification-in-progress', launcher, retired, f => retiredGoal(f, true));
  await legacyArchive(root, launcher);
}

async function legacyArchive(root: string, launcher: string) {
  await withFixture(root, 'legacy-archive', launcher, async f => {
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
    // Legacy commands require the real terminal.
    const stopDaemon = await isolateDaemonForSmokeTest();
    f.env.OMP_DAEMON_DIR = process.env.OMP_DAEMON_DIR!;
    const prompts = join(dirname(launcher), '..', 'prompts');
    const packaged = (path: string) => readFileSync(join(prompts, path), 'utf8').trim().replaceAll('\r\n', '\n');
    const sections = mainPromptSections(packaged);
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
    assert.equal(goalFormatColumn(db), 'format', 'Read-only archive commands must not migrate the legacy schema');
    assert.deepEqual(db.query('SELECT id, format, snapshot FROM goals').all(), [{ id: 1, format: 1, snapshot: archive }]);
    assert.deepEqual(f.gitState('after-archive'), before);
    assert.deepEqual(snapshot(dirname(repo)), privateBefore);
    f.evidence.snapshot('files', { label: 'legacy-export', files: snapshot(destination) });
  });
}

