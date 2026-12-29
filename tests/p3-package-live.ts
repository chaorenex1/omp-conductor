// Opt-in T005-R evidence; no build, lifecycle script, or publish is performed here.
// First run bun run build:workspace and set OMP_CONDUCTOR_LIVE=1, then:
// bun tests/p3-package-live.ts [evidence-root] [both|local|isolated] [all|checks|scenario] [existing.tgz]
// npm_config_offline=true uses a pre-populated npm cache; otherwise npm may resolve declared dependencies.
// The lsp scenario additionally needs the cached TypeScript language server used by p0-live.ts.
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Evidence } from './p0-driver.ts';
import { installedWorkspaceScenarios, runP0Live } from './p0-live.ts';
import { OfflineLspUnavailable } from './p0-typescript.ts';
import { p2Scenarios, runP2Live } from './p2-live.ts';
import { compatibility, nativeColdRevival, nativeGoalRollover, refused, sha256 } from './p3-package-cases.ts';

const repo = realpathSync.native(resolve(import.meta.dir, '..'));
const platform = process.platform;
const arch = process.arch;
const windows = platform === 'win32';
const target = `${platform}-${arch}`;
const backend = windows ? 'winfsp' : platform === 'linux' ? 'fuse3' : platform === 'darwin' ? 'macfuse' : null;
const native = 'native/workspace';
const dist = `${native}/dist/${target}`;
const filename = windows ? 'omp-workspace.exe' : 'omp-workspace';
const launcherPath = 'bin/omp-conductor.mjs';
const packageName = '@chaorenex1/omp-conductor';
const nativeRouting = { 'native-cold-revival': nativeColdRevival, 'native-goal-rollover': nativeGoalRollover };

type Install = { launcher: string; executable: string; manifest: string };
type PackReport = {
  name: string; version: string; filename: string; integrity: string;
  files: { path: string; size: number; mode: number }[];
};

function within(parent: string, path: string) {
  const rel = relative(parent, path);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function dump(path: string, value: unknown) {
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
}

function install(staging: string, evidence: string): Install {
  const node = Bun.which('node');
  const shim = Bun.which('npm');
  assert(node && shim, 'Node and npm must be on PATH');
  const npm = windows ? join(dirname(shim), 'node_modules', 'npm', 'bin', 'npm-cli.js') : realpathSync(shim);
  assert(existsSync(npm), `Cannot resolve npm CLI from ${shim}`);
  const npmEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(NODE_PATH|NODE_OPTIONS|BUN_OPTIONS)$/i.test(key)));
  const blankUser = join(staging, 'empty-user.npmrc');
  const blankGlobal = join(staging, 'empty-global.npmrc');
  writeFileSync(blankUser, '');
  writeFileSync(blankGlobal, '');
  const npmArgs = ['--ignore-scripts', '--no-audit', '--no-fund', '--update-notifier=false',
    '--userconfig', blankUser, '--globalconfig', blankGlobal];
  const archive = process.argv[5] && realpathSync.native(process.argv[5]);
  if (archive) assert(lstatSync(archive).isFile(), 'Expected a regular npm tarball');
  const [packed] = JSON.parse(execFileSync(node, [npm, 'pack', ...npmArgs, '--json', archive || repo], {
    cwd: staging, env: npmEnv, encoding: 'utf8', timeout: 30_000,
  })) as PackReport[];
  assert(packed && packed.name === packageName && basename(packed.filename) === packed.filename, 'Unexpected npm pack output');
  dump(join(evidence, 'pack.json'), packed);
  const tarball = join(staging, packed.filename);
  const bytes = readFileSync(tarball);
  assert.equal(packed.integrity, `sha512-${createHash('sha512').update(bytes).digest('base64')}`);
  if (archive) assert(bytes.equals(readFileSync(archive)), 'npm did not preserve the exact supplied tarball');
  copyFileSync(tarball, join(evidence, packed.filename));
  const members = new Set(packed.files.map(file => file.path));
  for (const file of [launcherPath, 'bin/bootstrap.ts', 'bin/shared-hooks.ts', 'src/host/extension.ts', 'src/resources/prompts.ts',
    'src/workspace/mount-verification-worker.ts', 'src/workspace/mount-mapping.ts',
    'prompts/main.md', 'prompts/coordinator.md', 'prompts/expert.md', 'prompts/coordinator/workspace.md',
    ...['assignments', 'communication', 'conflicts', 'coordination', 'delivery', 'handoff', 'planning', 'principles', 'supervision', 'workspace']
      .map(name => `prompts/collaboration/${name}.md`),
    'prompts/actions.json', 'prompts/guidance.json',
    'prompts/tools/handoff.md', 'prompts/tools/project.md', `${dist}/manifest.json`, `${dist}/${filename}`]) {
    assert(members.has(file), `Missing ${file} in the npm tarball; run bun run build:workspace first`);
  }
  for (const file of ['src/index.ts', 'src/prompt-assets.mjs', 'prompts/main/legacy.md', 'prompts/expert/pinned-check.md',
    'prompts/expert/inspection.md', 'prompts/expert/production.md', 'prompts/tools/task.md', 'prompts/tools/task-label.md']) {
    assert(!members.has(file), `Obsolete launcher asset ${file} was packed`);
  }
  assert(!packed.files.some(({ path }) => path.startsWith('prompts/templates/')), 'The tarball contains obsolete expert templates');
  assert(!packed.files.some(({ path }) => path.startsWith(`${native}/`) && !path.startsWith(`${native}/dist/`)),
    'The tarball contains native source or a developer build');

  const consumer = join(staging, 'consumer');
  mkdirSync(consumer);
  dump(join(consumer, 'package.json'), { private: true });
  const result = execFileSync(node, [npm, 'install', ...npmArgs, '--omit=dev', '--package-lock', '--', tarball], {
    cwd: consumer, env: npmEnv, encoding: 'utf8', timeout: 180_000,
  });
  writeFileSync(join(evidence, 'install.txt'), result);
  copyFileSync(join(consumer, 'package-lock.json'), join(evidence, 'package-lock.json'));
  const modules = realpathSync.native(join(consumer, 'node_modules'));
  const pkg = realpathSync.native(join(modules, packageName));
  assert(within(modules, pkg) && !within(repo, pkg), 'The installation links back into the repository');
  assert(!existsSync(join(pkg, native, 'core.hpp')) && !existsSync(join(pkg, native, 'build')), 'Installed package is not source-free');
  const launcher = realpathSync.native(join(pkg, launcherPath));
  assert(within(pkg, launcher));
  const installed = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'));
  assert.equal(installed.name, packageName);
  assert.equal(installed.version, packed.version);
  assert.equal(installed.bin['omp-conductor'], launcherPath);
  assert(existsSync(join(modules, '.bin', windows ? 'omp-conductor.cmd' : 'omp-conductor')), 'npm did not expose the installed bin');
  for (const file of members) {
    if (/^(bin|src|prompts)\//.test(file) || file.startsWith(`${dist}/`)) {
      const path = join(pkg, file);
      assert(lstatSync(path).isFile() && within(pkg, realpathSync.native(path)), `Not a package-owned file: ${file}`);
    }
  }
  const dependencies = JSON.parse(execFileSync(node, ['--input-type=module', '-e', `
    console.log(JSON.stringify(['@oh-my-pi/pi-coding-agent/cli.js', '@oh-my-pi/pi-natives']
      .map(name => [name, import.meta.resolve(name)])));
  `], { cwd: dirname(launcher), env: npmEnv, encoding: 'utf8', timeout: 10_000 })) as [string, string][];
  for (const [name, url] of dependencies) {
    const dependency = realpathSync.native(fileURLToPath(url));
    assert(within(modules, dependency), `${name} resolves outside the installed dependency tree`);
    const manifest = join(modules, name.startsWith('@oh-my-pi/pi-coding-agent') ? '@oh-my-pi/pi-coding-agent' : name, 'package.json');
    assert.equal(JSON.parse(readFileSync(manifest, 'utf8')).version, '19.8.14');
  }
  const executable = join(pkg, dist, filename);
  const manifest = join(pkg, dist, 'manifest.json');
  const metadata = JSON.parse(readFileSync(manifest, 'utf8'));
  const capability = `content-objects+collect-v2+discovery-fence-v${platform === 'darwin' ? 0 : 1}+mapping-attestation-v2+retained-sources-v1`;
  assert.deepEqual(metadata, { platform, arch, backend, protocol: 10, capability,
    sha256: sha256(readFileSync(executable)), enabled: true });
  if (!windows) assert(lstatSync(executable).mode & 0o111, 'npm stripped provider execute permission');
  const probe = execFileSync(executable, ['--probe'], { cwd: consumer, encoding: 'utf8', timeout: 5_000 });
  const reported = /^OMP-WORKSPACE (\d+) (\w+) [1-9]\d* ([\w+-]+)$/.exec(probe.trim());
  assert.deepEqual(reported?.slice(1), ['10', backend, capability]);
  dump(join(evidence, 'installed.json'), { packageName, target, launcher, manifest: metadata, executable, dependencies });
  return { launcher, executable, manifest };
}

async function componentRefusals(root: string, mode: Evidence['mode'], staged: Install) {
  const { launcher, executable, manifest } = staged;
  const expected = readFileSync(manifest);
  const metadata = JSON.parse(expected.toString());
  const program = readFileSync(executable);
  const reject = (name: string, reason: RegExp) => refused(root, name, mode, launcher, reason);
  for (const [name, path] of [['missing-provider', executable], ['missing-manifest', manifest]] as const) {
    const held = `${path}.acceptance-original`;
    renameSync(path, held);
    try { await reject(name, /Missing workspace component .*Reinstall the matching Conductor package/is); }
    finally { renameSync(held, path); }
  }
  try {
    writeFileSync(executable, Buffer.concat([program, Buffer.from([0])]));
    await reject('tampered-provider', /Workspace component sha256 mismatch/i);
    const wrongMachine = Buffer.from(program);
    if (windows) wrongMachine.writeUInt16LE(0xaa64, wrongMachine.readUInt32LE(60) + 4);
    else if (platform === 'linux') wrongMachine.writeUInt16LE(arch === 'x64' ? 183 : 62, 18);
    else wrongMachine.writeUInt32LE(arch === 'x64' ? 0x0100000c : 0x01000007, 4);
    writeFileSync(executable, wrongMachine);
    dump(manifest, { ...metadata, sha256: sha256(wrongMachine) });
    await reject('wrong-binary-architecture', /Wrong workspace binary architecture or file format/i);
    const oldProvider = Buffer.from(program);
    const marker = Buffer.from(metadata.capability + '\0', 'ascii');
    assert(oldProvider.includes(marker), 'Missing the compiled probe capability');
    for (let at = oldProvider.indexOf(marker); at >= 0; at = oldProvider.indexOf(marker, at + marker.length)) {
      oldProvider[at + marker.length - 2] = 0x30; // Advertise a provider without retained source support.
    }
    writeFileSync(executable, oldProvider);
    dump(manifest, { ...metadata, sha256: sha256(oldProvider) });
    await reject('old-binary-capability', /Workspace component capability mismatch/i);
  } finally {
    writeFileSync(executable, program);
    writeFileSync(manifest, expected);
  }
  for (const [field, value] of [['arch', arch === 'x64' ? 'arm64' : 'x64'], ['protocol', 9],
    ['backend', backend === 'winfsp' ? 'fuse3' : 'winfsp'],
    ['capability', metadata.capability.replace(/\+retained-sources-v1$/, '')], ['enabled', false]] as const) {
    dump(manifest, { ...metadata, [field]: value });
    try { await reject(`wrong-manifest-${field}`, new RegExp(`Workspace component ${field} mismatch`, 'i')); }
    finally { writeFileSync(manifest, expected); }
  }
}

if (import.meta.main) {
  assert.equal(process.env.OMP_CONDUCTOR_LIVE, '1', 'Set OMP_CONDUCTOR_LIVE=1 to run the installed native matrix.');
  assert(backend && (arch === 'x64' || (!windows && arch === 'arm64')), `No native package test for ${target}`);
  const root = resolve(process.argv[2] ?? join(tmpdir(), 'omp-conductor-p3-package-evidence'), target, randomUUID());
  const execution = process.argv[3] ?? 'both';
  assert(execution === 'both' || execution === 'local' || execution === 'isolated', `Unknown execution mode: ${execution}`);
  const modes: Evidence['mode'][] = execution === 'both' ? ['local', 'isolated'] : [execution];
  const available = [...new Set([...p2Scenarios, ...installedWorkspaceScenarios, ...Object.keys(nativeRouting)])];
  const selection = process.argv[4] ?? 'all';
  assert(['all', 'checks', ...available].includes(selection),
    `Unknown package scenario for ${target}: ${selection}. Available: ${available.join(', ')}.`);
  const scenarios = selection === 'checks' ? [] : selection === 'all' ? available : [selection];
  mkdirSync(root, { recursive: true });
  console.log(`T005-R ${target} package evidence: ${root}`);
  const staging = realpathSync.native(mkdtempSync(join(tmpdir(), 'omp-p3-package-')));
  const outcomes: { mode: Evidence['mode']; scenario: string; result: string; details?: string }[] = [];
  let stageError: string | undefined;
  try {
    let staged: Install;
    try {
      assert(!within(repo, staging), 'Choose a temporary directory outside the source checkout');
      staged = install(staging, root);
    } catch (error) {
      stageError = error instanceof Error ? error.stack ?? error.message : String(error);
      throw error;
    }
    for (const mode of modes) {
      const runs: [string, () => Promise<void>][] = [];
      if (selection === 'checks' || selection === 'all') {
        runs.push(['component-refusals', () => componentRefusals(root, mode, staged)],
          ['compatibility', () => compatibility(root, mode, staged.launcher)]);
      }
      for (const scenario of scenarios) {
        const route = nativeRouting[scenario as keyof typeof nativeRouting];
        if (route) runs.push([scenario, () => route(root, mode, staged.launcher)]);
        else {
          const runLive = installedWorkspaceScenarios.includes(scenario) ? runP0Live : runP2Live;
          runs.push([scenario, () => runLive(scenario, root, mode, staged.launcher)]);
        }
      }
      for (const [scenario, run] of runs) {
        try { await run(); outcomes.push({ mode, scenario, result: 'observed' }); }
        catch (error) {
          outcomes.push({ mode, scenario, result: error instanceof OfflineLspUnavailable ? 'not-executed' : 'failed',
            details: error instanceof Error ? error.stack : String(error) });
        }
      }
    }
    assert(outcomes.every(item => item.result === 'observed'), `Some package cases failed; see ${root}`);
  } finally {
    dump(join(root, 'matrix.json'), { target, enabled: true, selection, modes, stageError, outcomes });
    rmSync(staging, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
