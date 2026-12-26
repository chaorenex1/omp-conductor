import { strict as assert } from 'node:assert';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Database } from 'bun:sqlite';
import { isolateDaemonForSmokeTest } from '@oh-my-pi/pi-coding-agent/daemon/client';
import { Driver, Evidence, Fixture, original, read, rpc, terminal, x } from './p0-driver.ts';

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
    const fixture = new Fixture(evidence, { isolated: mode === 'isolated', launcherDefaults: true });
    try { await run(fixture); }
    finally { fixture.clean(); }
    evidence.saveStatus('observed');
  } catch (error) {
    evidence.saveStatus('failed', error instanceof Error ? error.stack : String(error));
    throw error;
  }
}

export function refused(root: string, name: string, mode: Evidence['mode'], launcher: string,
  reason: RegExp, phase?: 'P0' | 'P1' | 'P2', setup?: (f: Fixture) => void) {
  return withFixture(root, name, mode, launcher, async f => {
    setup?.(f);
    const before = fixtureSnapshots(f);
    const beforeGit = f.gitState('before-refusal');
    const env = f.launchEnv();
    if (phase) env[`OMP_CONDUCTOR_${phase}`] = '1';
    const proc = Bun.spawn([...f.args(), '--mode', 'rpc'], { cwd: f.cwd, env,
      stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', signal: AbortSignal.timeout(30_000) });
    const [exit, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    f.evidence.note('startup-result', { exit, signal: proc.signalCode, stdout, stderr, explicitPhase: phase ?? null });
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

function previewGoal(f: Fixture) {
  const { dev, ino, birthtimeNs } = statSync(f.cwd, { bigint: true });
  const rootIdentity = process.platform === 'win32' ? `${dev}:${ino}` : `${dev}:${ino}:${birthtimeNs}`;
  // Format 2 uses control protocol 1; the native component's wire version is separate.
  data(f, 2, JSON.stringify({ board: { ...board, workspace: { protocol: 1, goalId: randomUUID(), runEpoch: 0,
    goalRev: 0, mode: f.evidence.mode, root: f.cwd, rootIdentity } } }));
}

export async function compatibility(root: string, mode: Evidence['mode'], launcher: string, enabled: boolean) {
  const shared = enabled ? undefined : 'P0';
  await refused(root, 'unknown-schema', mode, launcher, /Unknown conductor control database schema/i, undefined, data);
  await refused(root, 'unknown-format', mode, launcher, /(?:Unsupported conductor state format|不支持的协调器状态格式)[：:]\s*99/i,
    shared, f => data(f, 99, '{}'));
  await refused(root, 'unknown-workspace-protocol', mode, launcher, /Invalid or unsupported conductor workspace protocol/i,
    shared, f => data(f, 2, JSON.stringify({ board: { ...board, workspace: { protocol: 99 } } })));
  await refused(root, 'legacy-in-progress', mode, launcher, /Close the existing legacy goal with its original protocol first/i,
    shared, f => data(f, 1, JSON.stringify({ board })));
  if (enabled) {
    await refused(root, 'preview-in-progress', mode, launcher, /Workspace phase mismatch: resume with the P0 launcher/i,
      undefined, previewGoal);
  } else {
    // The same installed POSIX launcher must not reopen shared data as legacy.
    await refused(root, 'no-downgrade-to-legacy', mode, launcher, /不支持的协调器状态格式[：:]\s*2/i,
      undefined, previewGoal);
    for (const phase of ['P1', 'P2'] as const) {
      await refused(root, `unqualified-${phase.toLowerCase()}`, mode, launcher,
        /Shared-workspace publication is not qualified/i, phase);
    }
    await withFixture(root, 'legacy-default', mode, launcher, async f => {
      const before = f.gitState('before-legacy');
      const driver = new Driver(f, ({ actor, index, tools, previous }) => {
        assert.equal(actor, 'Main');
        assert(!tools.includes('project'), 'The unqualified default loaded shared-workspace project tools');
        if (index === 0) return read(x);
        assert.notEqual(previous?.error, true);
        assert(previous && original.trim().split('\n').every(line => previous.text.includes(line)),
          'Legacy native read did not reach the project');
      });
      try { await rpc(driver, prompt); }
      finally { driver.stop(); }
      assert.match(readFileSync(join(f.evidence.dir, 'stderr.txt'), 'utf8'), /传统工作区协议，未启用共享工作区/);
      assert.deepEqual(f.gitState('after-legacy'), before);
    });
  }
  await legacyArchive(root, mode, launcher, enabled);
}

async function legacyArchive(root: string, mode: Evidence['mode'], launcher: string, shared: boolean) {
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
    const driver = new Driver(f, ({ actor, index }) => {
      assert.equal(actor, 'Main');
      assert.equal(index, 0);
      return undefined;
    });
    try {
      await terminal(driver, prompt, false, async (send, painted) => {
        await painted('main settled before inspecting history', 'P0 finished Main');
        if (shared) {
          send('/team-history\r');
          await painted('original archive', `#1 ${commit} · ${goal}`, true);
        }
        send(`/export-team ${shared ? '--goal=1 ' : ''}${destination}\r`);
        await painted('export confirmation', shared ? `Exported ${paths.length} files from the verified Git tree.` :
          `已导出版本 ${commit} 到`, true);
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
