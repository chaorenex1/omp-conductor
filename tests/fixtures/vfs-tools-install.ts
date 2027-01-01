import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const managers = ['npm', 'pnpm', 'bun'] as const;
type Manager = typeof managers[number];
type Cli = { argv: string[]; version: string; executable?: { requested: string; realpath: string; sha256: string } };
type ManagerConfig = { cli: Cli; lock: string; flags: string[]; lockSha256: string };
type ToolFailure = { state: 'unavailable' | 'prepare-error'; detail: string };
type Preparation = { root: string; cwd: string; env: Record<string, string> };
const appRoot = 'tools/vfs-install';
const marker = 'src/omp-market.txt';
const dependency = 'omp-vfs-offline-dependency';
const archiveName = 'fixture.tgz';
const registry = 'http://127.0.0.1:9';
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const shellQuote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
const regexQuote = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const lockfiles = { npm: 'package-lock.json', pnpm: 'pnpm-lock.yaml', bun: 'bun.lock' };
const flags: Record<Manager, string[]> = {
  npm: ['--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--install-links', '--registry', registry],
  pnpm: ['--offline', '--ignore-scripts', '--config.node-linker=hoisted', '--config.package-import-method=auto',
    '--config.manage-package-manager-versions=false', '--registry', registry],
  bun: ['--offline', '--ignore-scripts', '--backend=copyfile', '--registry', registry],
};

function run(argv: string[], cwd: string, env: Record<string, string>) {
  const result = Bun.spawnSync(argv, { cwd, env, stdout: 'pipe', stderr: 'pipe', timeout: 20_000, windowsHide: true });
  const stdout = result.stdout.toString().trim(), stderr = result.stderr.toString().trim();
  if (result.exitCode !== 0) throw new Error(`${argv.join(' ')} exited ${result.exitCode}: ${stderr}\n${stdout}`);
  return stdout;
}

export function commandPath(name: string, env: Record<string, string>) {
  const path = Object.entries(env).find(([key]) => key.toLowerCase() === 'path')?.[1];
  return Bun.which(name, { PATH: path });
}

export function managerArgv(id: Manager, found: string, node: string) {
  if (process.platform !== 'win32' || !/\.(?:cmd|bat)$/i.test(found)) return [found];
  const folder = dirname(found);
  const candidates = id === 'npm' ? [join(folder, 'node_modules/npm/bin/npm-cli.js')]
    : id === 'pnpm' ? [join(folder, 'node_modules/pnpm/bin/pnpm.cjs'), join(folder, '../pnpm/bin/pnpm.cjs')] : [];
  const direct = candidates.find(existsSync);
  if (!direct) throw new Error(`No direct entry point for the Windows shim ${found}`);
  return [node, direct];
}

export async function packageArchive() {
  const bytes = new Uint8Array(256 * 1024);
  let word = 0x458be46d;
  for (let i = 0; i < bytes.length; i++) {
    word ^= word << 13; word ^= word >>> 17; word ^= word << 5;
    bytes[i] = word;
  }
  const archive = await new Bun.Archive({
    'package/package.json': JSON.stringify({ name: dependency, version: '1.0.0', main: 'index.cjs', types: 'index.d.ts' }),
    'package/index.cjs': 'exports.value = "installed-offline-v1";\n',
    'package/index.d.ts': 'export const value: "installed-offline-v1";\n',
    'package/shared.bin': bytes,
  }).bytes();
  const tar = Buffer.from(archive.buffer, archive.byteOffset, archive.byteLength);
  // Bun.Archive stamps ustar headers with wall-clock time; lock integrity must not vary by fixture run.
  for (let offset = 0; offset < tar.length && tar[offset] !== 0;) {
    const size = parseInt(tar.toString('ascii', offset + 124, offset + 136), 8);
    tar.write('00000000000 ', offset + 136, 'ascii');
    tar.fill(32, offset + 148, offset + 156);
    let checksum = 0;
    for (let i = offset; i < offset + 512; i++) checksum += tar[i]!;
    tar.write(`${checksum.toString(8).padStart(6, '0')}\0 `, offset + 148, 'ascii');
    offset += (1 + Math.ceil(size / 512)) * 512;
  }
  return { payloadSha256: sha256(bytes), archiveBytes: Bun.gzipSync(tar) };
}

const compileConfig = JSON.stringify({ compilerOptions: {
  target: 'ES2022', module: 'Node16', strict: true, types: [], noEmitOnError: true, outDir: 'node_modules/.vfs-output',
}, files: ['src.ts'] });
const source = `import { value } from '${dependency}';\nexport function report(marker: string): string { return value + ':' + marker; }\n`;
const testSource = `const { test } = require('node:test');
const assert = require('node:assert/strict');
const { writeFileSync } = require('node:fs');
const { report } = require('./node_modules/.vfs-output/src.js');
test('emitted application uses the installed dependency and this branch', () => {
  const observed = report(process.env.VFS_EXPECTED_MARKER);
  assert.equal(observed, 'installed-offline-v1:' + process.env.VFS_EXPECTED_MARKER);
  writeFileSync('node_modules/.vfs-output/branch.txt', observed + '\\n', { flag: 'wx' });
});
`;

const runner = String.raw`const assert = require('node:assert/strict');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { isAbsolute, join, relative, sep } = require('node:path');
const [action, configPath] = process.argv.slice(2);
const root = process.cwd();
const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
const cache = fs.mkdtempSync(join(config.root, action + '-'));
const env = { ...process.env, ...config.env, BUN_INSTALL_CACHE_DIR: join(cache, 'bun-cache'), npm_config_cache: join(cache, 'npm-cache'),
  PNPM_HOME: join(cache, 'pnpm-home'), XDG_CACHE_HOME: join(cache, 'cache'), XDG_DATA_HOME: join(cache, 'data'),
  XDG_STATE_HOME: join(cache, 'state') };
delete env.BUN_OPTIONS;
delete env.NODE_OPTIONS;
function exec(argv, cwd, extraEnv = {}) {
  console.log('VFS_EXEC ' + JSON.stringify({ argv, cwd }));
  const child = spawnSync(argv[0], argv.slice(1), { cwd, env: { ...env, ...extraEnv }, stdio: 'inherit', timeout: 25_000, windowsHide: true });
  if (child.error) throw child.error;
  assert.equal(child.status, 0, JSON.stringify({ argv, signal: child.signal, status: child.status }));
}
function failedPreparation(evidence) {
  console.log('VFS_TOOL_PREPARATION ' + JSON.stringify({ action, ...evidence }));
  process.exitCode = 1;
}
function digest(path) { return createHash('sha256').update(fs.readFileSync(path)).digest('hex'); }
function fileBytes(path) {
  let total = 0;
  for (const child of fs.readdirSync(path, { withFileTypes: true })) {
    const next = join(path, child.name);
    if (child.isDirectory()) total += fileBytes(next);
    else if (child.isFile()) total += fs.statSync(next).size;
  }
  return total;
}
if (action === 'capabilities') {
  if (!config.python) failedPreparation(config.failures.python);
  else exec([...config.python.argv, 'tools/vfs-install/capabilities.py', cache], root);
} else {
  const manager = config.managers[action];
  if (!manager) failedPreparation(config.failures[action]);
  else {
    const marker = fs.readFileSync(config.marker, 'utf8').trim();
    assert(marker, 'Branch marker is empty');
    const app = join(root, 'tools/vfs-install', action);
    const lock = join(app, manager.lock);
    const nodeModules = join(app, 'node_modules');
    assert.equal(digest(lock), manager.lockSha256);
    assert.equal(digest(join(app, config.archiveName)), config.archiveSha256);
    if (fs.existsSync(nodeModules)) fs.rmSync(nodeModules, { recursive: true });
    const start = performance.now();
    const args = action === 'npm' ? ['ci'] : ['install', '--frozen-lockfile'];
    if (action === 'pnpm') args.push('--store-dir', join(cache, 'pnpm-store'));
    if (action === 'bun') args.push('--cache-dir', env.BUN_INSTALL_CACHE_DIR, '--config=' + config.bunfig);
    exec([...manager.cli.argv, ...args, ...manager.flags], app);
    const installMs = performance.now() - start;
    assert.equal(digest(lock), manager.lockSha256, 'Frozen input lockfile changed during install');
    const installed = require.resolve(config.dependency, { paths: [app] });
    const pathInApp = relative(nodeModules, installed);
    assert(pathInApp && pathInApp !== '..' && !pathInApp.startsWith('..' + sep) && !isAbsolute(pathInApp), installed);
    const info = fs.statSync(installed, { bigint: true });
    const payload = join(installed, '..', 'shared.bin');
    assert.equal(digest(payload), config.payloadSha256);
    exec([process.execPath, config.compiler, '--project', 'tsconfig.json'], app);
    exec([process.execPath, '--test', 'verify.cjs'], app, { VFS_EXPECTED_MARKER: marker });
    const output = join(nodeModules, '.vfs-output', 'src.js');
    const artifactPath = join(nodeModules, '.vfs-output', 'branch.txt');
    const artifact = fs.readFileSync(artifactPath, 'utf8').trimEnd();
    assert.equal(artifact, 'installed-offline-v1:' + marker);
    const appInfo = fs.statSync(app, { bigint: true });
    console.log('VFS_INSTALL ' + JSON.stringify({ manager: action, marker, artifact, version: manager.cli.version,
      node: process.version, cwd: root, app, dev: String(appInfo.dev), ino: String(appInfo.ino), pid: process.pid,
      installed, dependencyEntryLinks: Number(info.nlink), linkLayout: fs.lstatSync(join(nodeModules, config.dependency)).isSymbolicLink(),
      importMode: action === 'pnpm' ? 'hoisted-auto' : action === 'bun' ? 'copyfile' : 'tarball',
      lockSha256: manager.lockSha256, payloadSha256: config.payloadSha256,
      outputSha256: digest(output), artifactPath, artifactSha256: digest(artifactPath),
      logicalBytes: fileBytes(nodeModules), cache, cacheDev: String(fs.statSync(cache, { bigint: true }).dev),
      externalCacheBytes: fileBytes(cache), installMs, totalMs: performance.now() - start }));
  }
}
`;

const capabilityScript = String.raw`import errno
import json
import mmap
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

WINDOWS = os.name == 'nt'
if WINDOWS:
    import msvcrt
else:
    import fcntl


def lock(fd):
    if WINDOWS:
        msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
    else:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)


if len(sys.argv) == 3 and sys.argv[1] == 'try-lock':
    with open(sys.argv[2], 'r+b') as file:
        try:
            lock(file.fileno())
        except OSError as exc:
            if exc.errno not in (errno.EACCES, errno.EAGAIN, errno.EDEADLK):
                raise
            print(json.dumps({'state': 'contended', 'errno': exc.errno, 'winerror': getattr(exc, 'winerror', None)}))
        else:
            print(json.dumps({'state': 'acquired'}))
    sys.exit(0)


def probe(fn, *, unsupported=(), win_unsupported=()):
    try:
        return fn()
    except NotImplementedError as exc:
        return {'state': 'unsupported', 'detail': str(exc)}
    except (RuntimeError, subprocess.SubprocessError, json.JSONDecodeError) as exc:
        return {'state': 'error', 'detail': str(exc)}
    except OSError as exc:
        win = getattr(exc, 'winerror', None)
        missing = exc.errno in (errno.ENOSYS, errno.ENOTSUP, errno.EOPNOTSUPP, *unsupported) or win in (1, 50, *win_unsupported)
        return {'state': 'unsupported' if missing else 'error', 'errno': exc.errno, 'winerror': win, 'detail': str(exc)}


def correct(condition, message):
    if not condition:
        raise RuntimeError(message)


outside = Path(sys.argv[1])
# node_modules is ignored in the seeded project, including probe scratch below.
Path('node_modules').mkdir(exist_ok=True)
with tempfile.TemporaryDirectory(prefix='vfs-capabilities-', dir='node_modules') as scratch:
    disk = Path(scratch).absolute()
    sample = disk / 'sample'
    sample.write_bytes(b'fixture-input')
    relative_symlink = disk / 'symlink'
    hardlink = disk / 'hardlink'
    external_file = outside / 'cross-source'
    external_file.write_bytes(b'cross-volume-input')
    cross_destination = disk / 'cross-destination'
    device_a, device_b = external_file.stat().st_dev, sample.stat().st_dev

    def check_symlink():
        relative_symlink.symlink_to(sample.name)
        correct(relative_symlink.is_symlink() and os.readlink(relative_symlink) == sample.name
                and relative_symlink.read_bytes() == b'fixture-input', 'Symlink did not resolve the intended file')
        return {'state': 'native', 'target': sample.name}

    def check_hardlink():
        os.link(sample, hardlink)
        first, second = sample.stat(), hardlink.stat()
        correct(first.st_ino == second.st_ino and first.st_dev == second.st_dev and second.st_nlink >= 2
                and hardlink.read_bytes() == b'fixture-input', 'Hardlink did not share the intended file')
        return {'state': 'native', 'links': second.st_nlink}

    def check_cross_volume():
        try:
            os.replace(external_file, cross_destination)
        except OSError as exc:
            if exc.errno != errno.EXDEV and getattr(exc, 'winerror', None) != 17:
                raise
            correct(external_file.read_bytes() == b'cross-volume-input' and not cross_destination.exists(),
                    'Cross-device move changed a precondition despite reporting failure')
            shutil.copyfile(external_file, cross_destination)
            correct(cross_destination.read_bytes() == external_file.read_bytes(), 'Cross-device copy differs')
            return {'state': 'copy-fallback', 'move': 'unsupported', 'errno': exc.errno, 'winerror': getattr(exc, 'winerror', None)}
        correct(not external_file.exists() and cross_destination.read_bytes() == b'cross-volume-input', 'Move produced wrong bytes')
        return {'state': 'same-volume-control' if device_a == device_b else 'native'}

    def check_replace():
        source, destination = disk / 'rename-source', disk / 'rename-destination'
        source.write_bytes(b'new')
        destination.write_bytes(b'old')
        os.replace(source, destination)
        correct(not source.exists() and destination.read_bytes() == b'new', 'Atomic replace did not replace the destination')
        return {'state': 'native', 'primitive': 'os.replace'}

    def check_lock():
        path = disk / 'locked'
        path.write_bytes(b'lock')
        argv = [sys.executable, __file__, 'try-lock', str(path)]
        with path.open('r+b') as file:
            lock(file.fileno())
            blocked = json.loads(subprocess.check_output(argv, timeout=5))
        released = json.loads(subprocess.check_output(argv, timeout=5))
        correct(blocked['state'] == 'contended' and released['state'] == 'acquired', 'Independent contender did not see lock/release')
        return {'state': 'native', 'primitive': 'msvcrt.locking' if WINDOWS else 'flock', 'contender': blocked, 'afterRelease': released}

    def check_mapping():
        path = disk / 'mapped'
        path.write_bytes(b'before' + bytes(4090))
        with path.open('r+b') as file:
            view = mmap.mmap(file.fileno(), 4096, access=mmap.ACCESS_WRITE)
        with view:
            correct(view[:6] == b'before', 'Initial mapped bytes differ')
            view[:6] = b'after!'
            view.flush()
        correct(path.read_bytes() == b'after!' + bytes(4090), 'Mapped change after closing descriptor did not persist')
        return {'state': 'native', 'changedAfterDescriptorClose': True}

    results = {
        'symlink': probe(check_symlink, win_unsupported=(1314,)),
        'hardlink': probe(check_hardlink),
        'crossVolumeRename': probe(check_cross_volume),
        'atomicReplace': probe(check_replace),
        'lock': probe(check_lock),
        'mapping': probe(check_mapping),
    }
    print('VFS_CAPABILITIES ' + json.dumps({'cwd': os.getcwd(), 'pid': os.getpid(), 'python': sys.version.split()[0],
          'external': str(outside), 'externalDev': str(device_a), 'mountDev': str(device_b), 'operations': results}), flush=True)
    if any(row['state'] == 'error' for row in results.values()):
        sys.exit(1)
print('VFS_CAPABILITIES_CHECKED')
`;

export async function prepareVfsInstall({ root, cwd, env }: Preparation) {
  mkdirSync(root, { recursive: true });
  const baseline = join(cwd, appRoot);
  mkdirSync(baseline, { recursive: true });
  const { archiveBytes, payloadSha256 } = await packageArchive();
  const archiveSha256 = sha256(archiveBytes);
  const failures: Partial<Record<Manager | 'python', ToolFailure>> = {};
  const prepared: Partial<Record<Manager, ManagerConfig>> = {};
  const node = commandPath('node', env);
  if (!node) throw new Error('Offline installation fixture requires Node on the isolated fixture PATH');
  const compiler = fileURLToPath(import.meta.resolve('typescript/bin/tsc'));
  const bunfig = join(root, 'fixture.bunfig.toml');
  const npmrc = join(root, 'fixture.npmrc');
  const globalNpmrc = join(root, 'fixture-global.npmrc');
  for (const config of [bunfig, npmrc, globalNpmrc]) writeFileSync(config, '');
  const toolEnv = { npm_config_userconfig: npmrc, npm_config_globalconfig: globalNpmrc, XDG_CONFIG_HOME: join(root, 'config'),
    COREPACK_ENABLE_NETWORK: '0', COREPACK_HOME: join(root, 'corepack'), PNPM_DISABLE_SELF_UPDATE_CHECK: '1',
    BUN_NO_UPDATE_CHECK: '1', FORCE_COLOR: '0' };
  const hostEnv: Record<string, string> = { ...env, ...toolEnv };
  delete hostEnv.BUN_OPTIONS;
  delete hostEnv.NODE_OPTIONS;
  const compilerVersion = run([node, compiler, '--version'], root, hostEnv);
  const nodeVersion = run([node, '--version'], root, hostEnv);
  for (const id of managers) {
    // The mounted package-manager version can differ from the Bun running the installed OMP host.
    const requested = id === 'bun' ? process.env.OMP_CONDUCTOR_VFS_TEST_BUN : undefined;
    const found = requested ?? commandPath(id, env);
    if (found === null) {
      failures[id] = { state: 'unavailable', detail: `${id} is missing on the isolated fixture PATH` };
      continue;
    }
    const stage = mkdtempSync(join(root, `${id}-prepare-`));
    const cache = join(stage, 'cache');
    const stageEnv = { ...hostEnv, npm_config_cache: cache, BUN_INSTALL_CACHE_DIR: cache, PNPM_HOME: join(stage, 'pnpm-home'),
      XDG_CACHE_HOME: join(stage, 'xdg-cache'), XDG_DATA_HOME: join(stage, 'xdg-data'), XDG_STATE_HOME: join(stage, 'xdg-state') };
    const lock = lockfiles[id];
    const files = {
      'package.json': JSON.stringify({ name: `omp-vfs-${id}-consumer`, version: '1.0.0', private: true,
        dependencies: { [dependency]: `file:./${archiveName}` } }),
      [archiveName]: archiveBytes,
      'src.ts': source,
      'tsconfig.json': compileConfig,
      'verify.cjs': testSource,
    };
    for (const [path, contents] of Object.entries(files)) writeFileSync(join(stage, path), contents);
    try {
      let executable: Cli['executable'];
      let selected = found;
      if (requested !== undefined) {
        if (!isAbsolute(requested) || (process.platform === 'win32' && !/^[a-z]:[\\/].+\.exe$/i.test(requested))) {
          throw new Error('OMP_CONDUCTOR_VFS_TEST_BUN must name an absolute Bun executable');
        }
        selected = realpathSync.native(requested);
        if (process.platform === 'win32' && !/^[a-z]:[\\/].+\.exe$/i.test(selected)) {
          throw new Error('OMP_CONDUCTOR_VFS_TEST_BUN must resolve to a local Windows executable');
        }
        const hash = createHash('sha256');
        for await (const bytes of createReadStream(selected)) hash.update(bytes);
        executable = { requested, realpath: selected, sha256: hash.digest('hex') };
      }
      const argv = managerArgv(id, selected, node);
      const cli: Cli = { argv, version: run([...argv, '--version'], stage, stageEnv), executable };
      const args = ['install', ...flags[id]];
      if (id === 'npm') args.push('--package-lock-only');
      if (id === 'pnpm') args.push('--lockfile-only', '--store-dir', cache);
      if (id === 'bun') args.push('--lockfile-only', '--save-text-lockfile', '--cache-dir', cache, `--config=${bunfig}`);
      run([...argv, ...args], stage, stageEnv);
      const lockBytes = readFileSync(join(stage, lock));
      const target = join(baseline, id);
      mkdirSync(target);
      for (const [path, contents] of Object.entries(files)) writeFileSync(join(target, path), contents);
      writeFileSync(join(target, lock), lockBytes);
      prepared[id] = { cli, lock, flags: flags[id], lockSha256: sha256(lockBytes) };
    } catch (error) { failures[id] = { state: 'prepare-error', detail: String(error) }; }
  }
  const python = commandPath(process.platform === 'win32' ? 'python' : 'python3', env) ?? commandPath('python', env);
  let pythonCli: Cli | undefined;
  if (!python) failures.python = { state: 'unavailable', detail: 'Python is missing on the isolated fixture PATH' };
  else {
    try { pythonCli = { argv: [python, '-I'], version: run([python, '-I', '--version'], root, hostEnv) }; }
    catch (error) { failures.python = { state: 'prepare-error', detail: String(error) }; }
  }
  const config = join(root, 'fixture-inputs.json');
  writeFileSync(config, JSON.stringify({ root, env: toolEnv, managers: prepared, python: pythonCli, failures,
    compiler, bunfig, dependency, marker, archiveName, archiveSha256, payloadSha256 }));
  writeFileSync(join(baseline, 'run.cjs'), runner);
  writeFileSync(join(baseline, 'capabilities.py'), capabilityScript);
  return {
    commands: [...managers, 'capabilities' as const].map(id => ({ id,
      command: `${shellQuote(node.replaceAll('\\', '/'))} ${appRoot}/run.cjs ${id} ${shellQuote(config.replaceAll('\\', '/'))}`,
      expected: (expectedMarker: string) => id === 'capabilities' ? /^VFS_CAPABILITIES_CHECKED\r?$/m
        : new RegExp(`^VFS_INSTALL ${regexQuote(JSON.stringify({ manager: id, marker: expectedMarker.trim(),
          artifact: `installed-offline-v1:${expectedMarker.trim()}` }).slice(0, -1))},`, 'm'),
    })),
    evidence: { nodeVersion, compilerVersion, compiler, python: pythonCli, archiveSha256, payloadSha256, managers: prepared, failures },
  };
}
