const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { join, relative, resolve } = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');

const appPath = 'tools/vfs-fanout';
const dependencyPath = 'node_modules/omp-vfs-offline-dependency';
const outputPath = 'node_modules/.fanout-output';
const digest = path => createHash('sha256').update(fs.readFileSync(path)).digest('hex');
const emit = (name, data) => console.log(name + ' ' + JSON.stringify(data));
const indexPattern = /^[0-9]$/;
const app = __dirname;
const cwd = resolve(app, '../..');
const entry = join(app, dependencyPath, 'index.cjs');
const shared = join(app, dependencyPath, 'shared.bin');
const modules = join(app, 'node_modules');
const output = join(app, outputPath);

function localGate(value) {
  const endpoint = new URL(value);
  assert.equal(endpoint.protocol, 'http:');
  assert.equal(endpoint.hostname, '127.0.0.1');
  assert(endpoint.port && !endpoint.username && !endpoint.password && !endpoint.hash);
  return endpoint;
}

function verifyPackage(config) {
  assert.equal(digest(join(app, 'package-lock.json')), config.lockSha256);
  assert.equal(digest(join(app, 'fixture.tgz')), config.archiveSha256);
  assert.equal(relative(entry, require.resolve('omp-vfs-offline-dependency')), '');
  assert.equal(require(entry).value, 'installed-offline-v1');
  assert.equal(digest(shared), config.payloadSha256);
}

async function lifecycle() {
  // This file is written only by the parent of the actual npm process.
  const handoff = process.env.VFS_FANOUT_HANDOFF;
  assert(handoff);
  const run = JSON.parse(fs.readFileSync(handoff, 'utf8'));
  assert.equal(relative(app, process.cwd()), '');
  assert.equal(relative(cwd, run.cwd), '');
  assert.equal(relative(process.execPath, run.node), '');
  assert(fs.lstatSync(entry).isFile() && fs.lstatSync(shared).isFile(), 'npm did not materialize the dependency before the gate');
  assert(!fs.existsSync(output), 'npm ci did not clear the previous build');
  const endpoint = localGate(run.gate);
  for (const [key, value] of Object.entries({ index: run.index, phase: run.phase, pid: process.pid, npmPid: run.npmPid, cwd })) {
    endpoint.searchParams.set(key, String(value));
  }
  const began = performance.now();
  const deadline = began + 110_000;
  let polls = 0;
  while (performance.now() < deadline) {
    process.kill(run.npmPid, 0);
    const response = await fetch(endpoint, { redirect: 'error', signal: AbortSignal.timeout(8_000) });
    await response.text();
    polls++;
    if (response.status === 200) {
      fs.writeFileSync(join(run.runDir, 'lifecycle.json'), JSON.stringify({ index: run.index, phase: run.phase, cwd,
        npmPid: run.npmPid, lifecyclePid: process.pid, lifecycleParentPid: process.ppid,
        gatePolls: polls, gateMs: performance.now() - began, lifecycleRss: process.memoryUsage().rss }), { flag: 'wx' });
      return;
    }
    assert.equal(response.status, 202, 'The owner rejected this npm lifecycle arrival');
    await wait(300);
  }
  throw Error('The observed npm lifecycle gate did not release before its deadline');
}

function exec(argv, env, timeout = 20_000) {
  emit('VFS_FANOUT_EXEC', { argv, cwd: app });
  const child = spawnSync(argv[0], argv.slice(1), { cwd: app, env, stdio: 'inherit', windowsHide: true, timeout });
  if (child.error) throw child.error;
  assert.equal(child.status, 0, JSON.stringify({ argv, status: child.status, signal: child.signal }));
}

function build(config, index) {
  const start = performance.now();
  verifyPackage(config);
  assert(!fs.existsSync(output), 'Build started with stale output');
  exec([process.execPath, config.compiler, '--project', 'tsconfig.json'], config.env);
  exec([process.execPath, '--test', '--test-reporter=tap', 'fanout.test.cjs'],
    { ...config.env, VFS_FANOUT_INDEX: index, VFS_FANOUT_PAYLOAD: config.payloadSha256 });
  emit('VFS_FANOUT_BUILD', { index: Number(index), cwd, node: process.execPath, compiler: config.compiler,
    outputSha256: digest(join(output, 'src.js')), artifactSha256: digest(join(output, 'branch.txt')),
    totalMs: performance.now() - start, runnerRss: process.memoryUsage().rss });
}

async function install(config, index, phase, gate) {
  assert(['initial', 'reinstall', 'oracle'].includes(phase));
  localGate(gate);
  const isReinstall = phase === 'reinstall';
  assert.equal(fs.existsSync(modules), isReinstall, 'Unexpected existing dependencies before npm ci');
  const before = isReinstall ? { dependencySha256: digest(shared), artifactSha256: digest(join(output, 'branch.txt')) } : null;
  if (before) assert.equal(before.dependencySha256, config.payloadSha256);
  assert.equal(digest(join(app, 'package-lock.json')), config.lockSha256);
  assert.equal(digest(join(app, 'fixture.tgz')), config.archiveSha256);
  const runDir = join(config.runs, `${phase}-${index}`);
  fs.mkdirSync(runDir);
  const cache = join(runDir, 'cache');
  fs.mkdirSync(cache);
  const handoff = join(runDir, 'handoff.json');
  const env = { ...config.env, npm_config_cache: cache, VFS_FANOUT_HANDOFF: handoff };
  const argv = [...config.npm, 'ci', ...config.flags];
  emit('VFS_FANOUT_EXEC', { argv, cwd: app, cache });
  const since = performance.now();
  const npm = spawn(argv[0], argv.slice(1), { cwd: app, env, stdio: 'inherit', windowsHide: true,
    signal: AbortSignal.timeout(125_000) });
  await new Promise((ok, fail) => {
    npm.once('error', fail);
    npm.once('exit', (code, signal) => code === 0 ? ok() : fail(Error(`npm ci exited ${code} (${signal || 'no signal'})`)));
    assert(Number.isSafeInteger(npm.pid) && npm.pid > 0, 'No live npm process');
    fs.writeFileSync(handoff, JSON.stringify({ index: Number(index), phase, gate, cwd, node: process.execPath, npmPid: npm.pid, runDir }), { flag: 'wx' });
  });
  const installMs = performance.now() - since;
  const receipt = JSON.parse(fs.readFileSync(join(runDir, 'lifecycle.json'), 'utf8'));
  assert.equal(receipt.npmPid, npm.pid);
  assert.equal(receipt.index, Number(index));
  assert.equal(receipt.phase, phase);
  assert.equal(relative(receipt.cwd, cwd), '');
  verifyPackage(config);
  if (phase !== 'initial') build(config, index);
  emit('VFS_FANOUT_INSTALL', { ...receipt, npmExit: npm.exitCode, cwd, app, cache, dependency: entry, runnerPid: process.pid,
    node: process.execPath, npmVersion: config.npmVersion, compilerVersion: config.compilerVersion,
    lockSha256: digest(join(app, 'package-lock.json')), archiveSha256: digest(join(app, 'fixture.tgz')), payloadSha256: digest(shared),
    before, installMs, totalMs: performance.now() - since, runnerRss: process.memoryUsage().rss });
}

async function main() {
  const [action, configPath, index, phase, gate] = process.argv.slice(2);
  if (action === 'lifecycle') return lifecycle();
  assert.equal(relative(cwd, process.cwd()), '', `Fanout process did not start at the workspace root: ${process.cwd()}`);
  assert.equal(relative(app, join(cwd, appPath)), '');
  assert(indexPattern.test(index), 'Fanout group index must be 0 through 9');
  if (action === 'release') {
    assert(fs.lstatSync(modules).isDirectory());
    fs.rmSync(modules, { recursive: true });
    assert(!fs.existsSync(modules));
    emit('VFS_FANOUT_RELEASE', { cwd, index: Number(index), removed: appPath + '/node_modules' });
    return;
  }
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.equal(relative(config.node, process.execPath), '');
  if (action === 'install') await install(config, index, phase, gate);
  else if (action === 'build') build(config, index);
  else throw Error(`Unknown fanout action: ${action}`);
}

main().catch(error => { console.error(error); process.exitCode = 1; });
