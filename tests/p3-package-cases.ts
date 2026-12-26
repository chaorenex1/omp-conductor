import { strict as assert } from 'node:assert';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Database } from 'bun:sqlite';
import { isolateDaemonForSmokeTest } from '@oh-my-pi/pi-coding-agent/daemon/client';
import { Driver, Evidence, Fixture, terminal } from './p0-driver.ts';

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

async function withFixture(root: string, name: string, mode: Evidence['mode'], launcher: string, run: (f: Fixture) => Promise<void>) {
  const evidence = new Evidence(root, name, mode, launcher);
  console.log(`Package ${name} ${mode}: ${evidence.dir}`);
  try {
    const fixture = new Fixture(evidence, { isolated: mode === 'isolated' });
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
    f => data(f, 2, JSON.stringify({ board: { ...board, workspace: { protocol: 99 } } })));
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
    const main = packaged('main.md').split(/^@\.\//m)[0]!.trim();
    const sections = [main, ...['names', 'initialization', 'publication', 'delivery'].map(key => packaged(`collaboration/${key}.md`))];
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
