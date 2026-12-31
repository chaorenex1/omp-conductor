import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, watch, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { Process, PtySession, type PtyRunResult } from '@oh-my-pi/pi-natives';
import { listTeams, openNamedTeam } from '../src/storage/workspace-store.ts';

// Run against a built or packaged launcher: bun tests/panel-pty.ts [launcher.mjs]
const launcher = process.argv[2] ? realpathSync(process.argv[2]) : fileURLToPath(new URL('../bin/omp-conductor.mjs', import.meta.url));
const temp = realpathSync.native(mkdtempSync(join(tmpdir(), 'conductor-panel-pty-')));
const cwd = join(temp, 'project');
const profile = join(temp, 'profile');
const daemonDirectory = join(temp, 'daemon');
const env: Record<string, string> = {};
for (const [key, value] of Object.entries(process.env)) {
  if (value && /^(path|pathext|systemroot|windir|comspec|lang|shell|programfiles.*|systemdrive|number_of_processors)$/i.test(key)) env[key] = value;
}
Object.assign(env, { HOME: temp, USERPROFILE: temp, APPDATA: temp, LOCALAPPDATA: temp,
  XDG_CONFIG_HOME: join(temp, 'config'), XDG_CACHE_HOME: join(temp, 'cache'),
  XDG_DATA_HOME: join(temp, 'data'), XDG_STATE_HOME: join(temp, 'state'),
  TEMP: temp, TMP: temp, TMPDIR: temp, PI_CODING_AGENT_DIR: profile, TERM: 'xterm-256color', PI_OFFLINE: '1', PI_NO_SYNC_OUTPUT: '1',
  OMP_AUTH_ENCRYPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(temp, 'empty.gitconfig'),
  OMP_DAEMON_DIR: daemonDirectory, OMP_DAEMON_IDLE_GRACE_MS: '100', OMP_DAEMON_RESUME_LEASE_GRACE_MS: '100' });
const pty = new PtySession();
let output = '';
let from = 0;
let negotiating = true;
let exit: PtyRunResult | undefined;
let chunkError: Error | null = null;
const launch: { pid?: number; process?: Process | null } = {};
let failure: unknown;
let wake = Promise.withResolvers<void>();
let running: Promise<PtyRunResult> | undefined;
let daemon: Bun.Subprocess<'ignore', 'ignore', 'pipe'> | undefined;

function git(...args: string[]) {
  const { exitCode, stdout, stderr } = Bun.spawnSync(['git', ...args], { cwd, env });
  assert.equal(exitCode, 0, stderr.toString());
  return stdout.toString().trimEnd();
}
try {
  for (const folder of [cwd, profile, daemonDirectory]) mkdirSync(folder);
  writeFileSync(join(profile, 'config.yml'), JSON.stringify({
    modelRoles: { default: 'offline/panel', smol: 'offline/panel' }, lsp: { enabled: false },
    startup: { setupWizard: false, checkUpdate: false, quiet: true },
  }));
  writeFileSync(join(profile, 'models.yml'), JSON.stringify({ providers: { offline: {
    baseUrl: 'http://127.0.0.1:1/v1', api: 'openai-completions', auth: 'none',
    models: [{ id: 'panel', name: 'Panel Offline', contextWindow: 8192, maxTokens: 1024 }],
  } } }));
  writeFileSync(join(cwd, '.gitignore'), '.omp/\n');
  writeFileSync(join(cwd, 'fixture.txt'), 'original\n');
  git('init', '-qb', 'fixture');
  git('add', '.gitignore', 'fixture.txt');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'seed');
  writeFileSync(join(cwd, 'fixture.txt'), 'staged\n');
  git('add', 'fixture.txt');
  writeFileSync(join(cwd, 'fixture.txt'), 'unstaged\n');
  const head = git('rev-parse', 'HEAD');
  const index = readFileSync(join(cwd, '.git', 'index'));
  const team = openNamedTeam(cwd, 'KeepTeam', 'Inspect the result', 'Inspect parallel teams');
  const first = team.claimCoordinator('first');
  const keepId = first.goalId;
  team.mutate(board => { board.goalPlan = { revision: 1, text: 'First review', conditions: [] }; }, first);
  team.releaseCoordinator(first);
  team.close();
  const resumed = openNamedTeam(cwd, 'KeepTeam', 'Keep this result', 'Retain reviewed work');
  const second = resumed.claimCoordinator('second', board => {
    const ws = board.workspace!;
    ws.coordinatorLaunch = { id: 'second', runEpoch: ws.runEpoch, member: 'KeepTeam-2', parent: 'Main', role: 'task',
      callId: 'review', itemIndex: 0, phase: 'settled' };
  }, { preparation: true });
  resumed.releaseCoordinator(second);
  resumed.close();
  const retired = openNamedTeam(cwd, 'RemoveTeam', 'Review before removing', 'Inspect parallel teams');
  const removeId = retired.view().workspace!.goalId;
  retired.close();
  const beforeCancel = listTeams(cwd);

  // Prestart this exact OMP daemon as an owned process. The runtime DB is created
  // only after obtaining the private daemon lock, so the launcher cannot spawn a competitor.
  const hostCli = Bun.resolveSync('@oh-my-pi/pi-coding-agent/cli.js', dirname(launcher));
  daemon = Bun.spawn([process.execPath, '--no-env-file', '--no-install', hostCli, '__omp_worker_daemon'], {
    cwd: dirname(hostCli), env: { ...env, OMP_DAEMON_IDLE_GRACE_MS: '45000' },
    stdin: 'ignore', stdout: 'ignore', stderr: 'pipe', windowsHide: true,
  });
  const dbFile = join(daemonDirectory, 'daemon.db');
  const started = Promise.withResolvers<void>();
  const checkDaemon = () => { if (existsSync(dbFile)) started.resolve(); };
  const startupWatch = watch(daemonDirectory, checkDaemon);
  const startupTimer = setTimeout(() => started.reject(new Error('The isolated OMP daemon did not open its runtime database.')), 6000);
  try {
    checkDaemon();
    await Promise.race([started.promise, daemon.exited.then(async code => {
      throw new Error(`The isolated OMP daemon exited before startup (${code}): ${await new Response(daemon!.stderr).text()}`);
    })]);
  } finally {
    clearTimeout(startupTimer);
    startupWatch.close();
  }

  const node = Bun.spawnSync(['node', '-p', 'process.execPath'], { cwd, env });
  assert.equal(node.exitCode, 0, node.stderr.toString());
  running = pty.startArgv({ application: node.stdout.toString().trim(), args: [launcher, '--cwd', cwd,
    '--no-title', '--no-session', '--no-context-files', '--model', 'offline/panel', '--thinking', 'off'],
  cwd, env, cols: 118, rows: 37, timeoutMs: 45000 }, (error, chunk) => {
    if (error) chunkError = error;
    const offset = output.length;
    output += chunk;
    if (negotiating) {
      // Unlike an emulator, the headless PTY has no DA1 or cursor response of its own.
      const start = Math.max(0, offset - 3);
      for (const query of output.slice(start).matchAll(/\x1b\[(?:c|6n)/g)) {
        if (start + query.index + query[0].length <= offset) continue;
        pty.write(query[0] === '\x1b[c' ? '\x1b[?1;2c' : '\x1b[1;1R');
      }
    }
    wake.resolve();
  }, (error, pid) => {
    if (error) chunkError = error;
    else {
      launch.pid = pid;
      launch.process = Process.fromPid(pid);
    }
    wake.resolve();
  }).then(result => { exit = result; wake.resolve(); return result; }, error => {
    chunkError = error instanceof Error ? error : new Error(String(error));
    wake.resolve();
    throw error;
  });

  const send = (text: string) => { from = output.length; pty.write(text); };
  async function painted(texts: string[], deadline = 4000) {
    let expired = false;
    const timer = setTimeout(() => { expired = true; wake.resolve(); }, deadline);
    try {
      for (;;) {
        if (chunkError) throw chunkError;
        const screen = stripVTControlCharacters(output.slice(from));
        if (texts.every(text => screen.includes(text))) return;
        assert(!exit && !expired, `Missing terminal paint ${JSON.stringify(texts)} (PID ${launch.pid ?? 'unavailable'}, exit ${
          JSON.stringify(exit)}):\n${stripVTControlCharacters(output).slice(-4500)}\nRaw tail: ${JSON.stringify(output.slice(-240))}`);
        await wake.promise;
        wake = Promise.withResolvers<void>();
      }
    } finally { clearTimeout(timer); }
  }

  await painted(['Conductor · Main', 'Panel Offline'], 12000);
  negotiating = false;
  send('/team KeepTeam-2\r');
  await painted(['成员', '任务', '变更', '交付', '记录', '切换团队', '筛选成员', 'KeepTeam-2 · Keep this result']);
  send('\r');
  await painted(['当前目标：Keep this result', '团队：KeepTeam-2 · 目标 r2', '角色：协调者']);
  send('\x1b');
  await painted(['Enter 展开详情']);
  send('t');
  await painted(['团队总览', 'KeepTeam-2', 'First review', 'RemoveTeam']);
  send('/First review\r');
  await painted(['筛选：First review']);
  send('\r');
  await painted(['KeepTeam · First review', '历史派工', '成员']);
  send('\r');
  await painted(['本轮派工：Inspect the result', '本轮简报：Inspect parallel teams']);
  send('\x1b');
  await painted(['Enter 展开详情']);
  send('t');
  await painted(['团队总览', 'KeepTeam-2', 'RemoveTeam']);
  send('/RemoveTeam\r');
  await painted(['筛选：RemoveTeam']);
  send('\r');
  await painted(['RemoveTeam · Review before removing', '成员']);
  from = output.length;
  pty.resize(56, 22);
  await painted(['筛选成员', '切换团队']);
  send('\r');
  await painted(['收起详情']);
  send('\x1b');
  await painted(['筛选成员']);
  from = output.length;
  pty.resize(118, 37);
  await painted(['筛选成员', '切换团队']);
  send('t');
  await painted(['团队总览', 'KeepTeam']);
  send('\x1b');
  await painted(['RemoveTeam · Review before removing']);
  send('\x1b');
  await painted(['Panel Offline']);
  send('/team KeepTeam\r');
  await painted(['KeepTeam · First review', '历史派工']);
  send('\x1b');
  await painted(['Panel Offline']);
  send('/workspace\r');
  await painted([keepId, removeId]);
  const clean = '/workspace clean RemoveTeam\r';
  send(clean);
  await painted(['Clean selected workspaces?', removeId]);
  send('\x1b[B');
  await painted(['❯ No']);
  send('\r');
  await painted(['Panel Offline']);
  assert.deepEqual(listTeams(cwd), beforeCancel);
  send(clean);
  await painted(['Clean selected workspaces?', removeId]);
  // OMP's Yes/No selector starts with Yes. Home makes the choice explicit.
  send('\x1b[H\r');
  await painted(['"RemoveTeam": removed']);
  assert.deepEqual(listTeams(cwd).map(board => board.workspace!.goalId), [keepId]);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.deepEqual(readFileSync(join(cwd, '.git', 'index')), index);
  assert.equal(readFileSync(join(cwd, 'fixture.txt'), 'utf8'), 'unstaged\n');
  send('\x04');
  const result = await running;
  assert.equal(result.exitCode, 0);
  assert(!result.timedOut && !result.cancelled);
  console.log('PTY: member-first team view at 118 and 56 columns, expansion, team switching, cleanup preview, cancellation and confirmation; other team, worktree, index and HEAD preserved.');
} catch (error) {
  failure = error;
  throw error;
} finally {
  if (running && !exit) {
    launch.process?.killTree();
    if (pty.pid() !== null) pty.kill();
  }
  await running?.catch(() => {});
  if (daemon) {
    if (daemon.exitCode === null) daemon.kill();
    await daemon.exited;
  }
  try { await rm(temp, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }); }
  catch (error) {
    if (!failure) throw error;
    console.warn('Could not remove the offline PTY fixture:', error);
  }
}
