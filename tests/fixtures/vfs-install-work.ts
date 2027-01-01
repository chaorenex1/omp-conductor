import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statfsSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { call, type Step, type ToolResult } from '../p0-driver.ts';
import { native, string } from '../p1-live-driver.ts';
import { inside, sha256 } from '../team-acceptance-install.ts';
import { artifacts, compactArtifacts } from './git-baseline-storage.ts';
import { bash, markedJson, wireEdit, wireWrite, type VfsOmp } from './vfs-omp.ts';
import { digestFile } from './vfs-storage.ts';
import { commandPath, managerArgv, packageArchive } from './vfs-tools-install.ts';

const app = 'tools/vfs-fanout';
const privateRoot = `${app}/node_modules`;
const dependency = 'omp-vfs-offline-dependency';
const dependencyRoot = `${privateRoot}/${dependency}`;
const output = `${privateRoot}/.fanout-output`;
const sourceFile = 'fanout_token.go';
const useFile = 'fanout_use.go';
const seedMarker = 'FANOUT_MARK_BASE';
const testName = 'fanout compiler output resolves the local dependency and consumes this group source';
const archiveName = 'fixture.tgz';
const installFlags = ['--offline', '--foreground-scripts', '--no-audit', '--no-fund', '--install-links',
  '--registry', 'http://127.0.0.1:9', '--loglevel=error', '--update-notifier=false'];
const reserveBytes = 64n * 1024n * 1024n;
const payloadBytes = 256 * 1024;
const runtime = `${app}/fanout.cjs`;
const testFile = `${app}/fanout.test.cjs`;
const npmManifest = `${app}/package.json`;
const lockFile = `${app}/package-lock.json`;
const archiveFile = `${app}/${archiveName}`;
const unresolved = /no (?:configured|available|active|running) (?:language |LSP )?servers?|incomplete|failed to start|timed out|not supported/i;
const shellQuote = (arg: string) => `'${arg.replaceAll("'", "'\\''")}'`;
const shellPath = (path: string) => shellQuote(path.replaceAll('\\', '/'));
const tokenSource = (marker: string) => `package fanout\n\nconst FanoutTag = "${marker}"\n`;

export type FanoutPhase = 'initial' | 'reinstall';
type FileBody = { path: string; bytes: number; sha256: string };
export type FanoutManifest = { files: FileBody[]; logicalBytes: number; uniqueBytes: number };
type CacheObservation = {
  cache: string; physicalCache: { files: number; bytes: number; allocated: number | null };
  cacheFiles: { path: string; bytes: number; allocated: number | null; sha256: string }[];
  archiveByteCopies: string[];
};
type FanoutInstall = Record<string, unknown> & CacheObservation & {
  index: number; phase: FanoutPhase; cwd: string; npmPid: number; lifecyclePid: number; npmExit: 0;
};
type FanoutWorkEvidence = {
  archiveSha256: string; archiveBytes: number; payloadSha256: string; payloadBytes: number; lockSha256: string;
  inputsSha256: string; npm: string[]; node: string; compiler: string;
  nodeVersion: string; npmVersion: string; compilerVersion: string; goVersion: string; goplsVersion: string;
  goEnv: Record<string, string>;
  binaries: { requested: string; resolved: string; bytes: number; digest: string }[];
  oracle: FanoutManifest & CacheObservation & { root: string; manifestSha256: string;
    build: Record<string, unknown>; install: Record<string, unknown> };
};
export interface FanoutWork {
  evidence: FanoutWorkEvidence;
  privateRoots: string[];
  dependencyPath: string;
  artifactPath: string;
  duplicatePath: string;
  slotPath(index: number): string;
  expected(index: number): FanoutManifest;
  install(index: number, phase: FanoutPhase, gate: URL): Step;
  cachePath(index: number, phase: FanoutPhase): string;
  release(index: number): Step;
  tools(index: number, cwd: string): AsyncGenerator<Step, void, ToolResult>;
  verifyInstall(text: string, cwd: string, index: number, phase: FanoutPhase): FanoutInstall;
  manifest(cwd: string, index: number): Promise<FanoutManifest>;
}

function slot(index: number) {
  assert(Number.isInteger(index) && index >= 0 && index < 10, `Invalid fanout index: ${index}`);
  return String(index).padStart(2, '0');
}

function marker(index: number) { return `FANOUT_MARK_${slot(index)}`; }

function file(path: string, bytes: string | Uint8Array): FileBody {
  return { path, bytes: Buffer.byteLength(bytes), sha256: sha256(bytes) };
}

function summarize(files: FileBody[]): FanoutManifest {
  files.sort((a, b) => a.path.localeCompare(b.path));
  const unique = new Map(files.map(row => [`${row.sha256}:${row.bytes}`, row.bytes]));
  return { files, logicalBytes: files.reduce((total, row) => total + row.bytes, 0),
    uniqueBytes: [...unique.values()].reduce((total, bytes) => total + bytes, 0) };
}

function inventory(cwd: string, expected?: FanoutManifest) {
  const files: FileBody[] = [];
  const known = new Map(expected?.files.map(row => [row.path, row]));
  function walk(path: string) {
    const info = lstatSync(join(cwd, path));
    if (info.isDirectory()) {
      if (expected) assert(known.keys().some(member => member.startsWith(`${path}/`)), `Unexpected directory ${path}`);
      for (const entry of readdirSync(join(cwd, path))) walk(`${path}/${entry}`);
      return;
    }
    assert(info.isFile(), `Unexpected symlink or non-file in fanout install: ${path}`);
    assert(info.size > 0 && info.size <= payloadBytes && files.length < 32, `Unexpected synthetic npm payload size or file count: ${path}`);
    if (expected) assert.equal(info.size, known.get(path)?.bytes, `Wrong installed size or unknown path: ${path}`);
    const bytes = readFileSync(join(cwd, path));
    assert.equal(bytes.length, info.size, `File changed during readback: ${path}`);
    files.push(file(path, bytes));
  }
  walk(privateRoot);
  const result = summarize(files);
  if (expected) assert.deepEqual(result, expected, `Installed manifest differs from the independent physical oracle under ${cwd}`);
  return result;
}

function fixtureCommand(argv: string[], cwd: string, env: Record<string, string>) {
  return execFileSync(argv[0]!, argv.slice(1), { cwd, env, encoding: 'utf8', timeout: 20_000,
    windowsHide: true, maxBuffer: 64 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function inspectCache(reportedPath: unknown, expectedPath: string, scratch: string, archiveSha256: string): CacheObservation {
  const cache = string(reportedPath);
  assert.equal(relative(expectedPath, cache), '', 'Wrong attempt-private npm cache');
  assert(inside(scratch, realpathSync.native(cache)), 'npm cache escaped the external fixture');
  const entries = artifacts(cache);
  const cacheFiles = entries.map(row => {
    const path = join(cache, row.path);
    assert(lstatSync(path).isFile(), `Unexpected symlink or non-file in npm cache: ${row.path}`);
    return { ...row, sha256: sha256(readFileSync(path)) };
  });
  return { cache, physicalCache: compactArtifacts(entries), cacheFiles,
    archiveByteCopies: cacheFiles.filter(row => row.sha256 === archiveSha256).map(row => row.path) };
}

function pickFile(manifest: FanoutManifest, path: string) {
  const row = manifest.files.find(member => member.path === path);
  assert(row, `Missing manifest member ${path}`);
  return row;
}

function parseBuild(text: string, root: string, index: number, node: string, compiler: string, expected: FanoutManifest) {
  const result = markedJson(text, 'VFS_FANOUT_BUILD ');
  assert.equal(result.index, index);
  assert.equal(relative(root, string(result.cwd)), '');
  assert.equal(relative(node, string(result.node)), '');
  assert.equal(relative(compiler, string(result.compiler)), '');
  assert.equal(result.outputSha256, pickFile(expected, `${output}/src.js`).sha256);
  assert.equal(result.artifactSha256, pickFile(expected, `${output}/branch.txt`).sha256);
  assert(text.includes(`ok 1 - ${testName}`) && /^# fail 0\r?$/m.test(text), 'Node test did not report the real fixture assertion and exit');
  return result;
}

export async function prepareFanoutWork(h: VfsOmp): Promise<FanoutWork> {
  const f = h.fixture;
  const scratch = join(f.dir, 'fanout');
  mkdirSync(scratch);
  const space = statfsSync(scratch, { bigint: true });
  const available = space.bavail * space.bsize;
  h.evidence.note('fanout-package-reserve', { scratch, available: String(available), required: String(reserveBytes) });
  assert(available >= reserveBytes, 'Fanout offline npm workload requires 64 MiB of external fixture space');
  const physical = join(scratch, 'oracle');
  const runs = join(scratch, 'runs');
  const cachePath = (index: number, phase: FanoutPhase | 'oracle') => join(runs, `${phase}-${Number(slot(index))}`, 'cache');
  mkdirSync(join(physical, app), { recursive: true });
  mkdirSync(runs);
  const node = f.node;
  const npmPath = commandPath('npm', f.env), go = commandPath('go', f.env), gopls = commandPath('gopls', f.env);
  assert(npmPath && go && gopls, 'Fanout requires npm, Go and gopls on the isolated fixture PATH');
  const npm = managerArgv('npm', npmPath, node);
  const compiler = fileURLToPath(import.meta.resolve('typescript/bin/tsc'));
  // Every concurrently launched gopls gets the same isolated, offline Go setup as the single-group control.
  const goEnv = { GOTOOLCHAIN: 'local', GOPROXY: 'off', GOSUMDB: 'off', GOWORK: 'off', GOMAXPROCS: '2', GOFLAGS: '-p=2' };
  Object.assign(f.env, goEnv);
  const npmrc = join(scratch, 'npmrc'), globalNpmrc = join(scratch, 'global-npmrc');
  writeFileSync(npmrc, '');
  writeFileSync(globalNpmrc, '');
  const env = { ...f.env, npm_config_userconfig: npmrc, npm_config_globalconfig: globalNpmrc,
    npm_config_cache: join(scratch, 'lock-cache'), COREPACK_ENABLE_NETWORK: '0', FORCE_COLOR: '0' };
  const nodeVersion = fixtureCommand([node, '--version'], physical, env);
  const npmVersion = fixtureCommand([...npm, '--version'], physical, env);
  const compilerVersion = fixtureCommand([node, compiler, '--version'], physical, env);
  const goVersion = fixtureCommand([go, 'version'], physical, env);
  const goplsVersion = fixtureCommand([gopls, 'version'], physical, env);
  const { archiveBytes, payloadSha256 } = await packageArchive();
  const archiveSha256 = sha256(archiveBytes);
  const sources: Record<string, string> = {
    'go.mod': 'module example.invalid/omp-vfs-fanout\n\ngo 1.22\n',
    [sourceFile]: tokenSource(seedMarker),
    [useFile]: 'package fanout\n\nconst FanoutUse = FanoutTag\n',
    [`${app}/.gitignore`]: 'node_modules/\n',
    [npmManifest]: JSON.stringify({ name: 'omp-vfs-fanout', version: '1.0.0', private: true,
      dependencies: { [dependency]: `file:./${archiveName}` }, scripts: { postinstall: 'node fanout.cjs lifecycle' } }) + '\n',
    [`${app}/tsconfig.json`]: JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'Node16', strict: true,
      types: [], noEmitOnError: true, outDir: 'node_modules/.fanout-output' }, files: ['src.ts'] }) + '\n',
    [`${app}/src.ts`]: `import { value } from '${dependency}';\nexport function report(marker: string): string { return value + ':' + marker; }\n`,
    [runtime]: readFileSync(join(import.meta.dir, 'vfs-install-work-run.cjs'), 'utf8'),
    [testFile]: readFileSync(join(import.meta.dir, 'vfs-install-work-app.cjs'), 'utf8'),
  };
  for (const [path, body] of Object.entries(sources)) writeFileSync(join(physical, path), body);
  writeFileSync(join(physical, archiveFile), archiveBytes);
  fixtureCommand([...npm, 'install', '--package-lock-only', '--ignore-scripts',
    ...installFlags.filter(flag => flag !== '--foreground-scripts')], join(physical, app), env);
  const lock = readFileSync(join(physical, lockFile), 'utf8');
  const lockSha256 = sha256(lock);
  const packageLock = JSON.parse(lock);
  assert.deepEqual(Object.keys(packageLock.packages).sort(), ['', `node_modules/${dependency}`]);
  const locked = packageLock.packages[`node_modules/${dependency}`];
  assert.equal(locked.resolved, `file:${archiveName}`);
  assert.equal(locked.integrity, `sha512-${new Bun.CryptoHasher('sha512').update(archiveBytes).digest('base64')}`);
  h.seed({ ...sources, [lockFile]: lock });
  writeFileSync(join(f.cwd, archiveFile), archiveBytes);
  const configPath = join(scratch, 'inputs.json');
  writeFileSync(configPath, JSON.stringify({ npm, node, compiler, flags: installFlags, env, runs,
    archiveSha256, lockSha256, payloadSha256, npmVersion, compilerVersion }));

  // The physical oracle uses the same offline npm, Node, tsc, lifecycle and tests.
  // Only expected group-varying sidecars are substituted, from independently known text.
  const oracleIndex = 0;
  writeFileSync(join(physical, sourceFile), tokenSource(marker(oracleIndex)));
  let oracleArrivals = 0;
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
    const url = new URL(request.url);
    if (request.method !== 'GET' || url.pathname !== '/fanout-oracle' || url.searchParams.get('phase') !== 'oracle' ||
      url.searchParams.get('index') !== String(oracleIndex) || url.searchParams.get('cwd') !== physical) return new Response(null, { status: 409 });
    oracleArrivals++;
    return new Response(null, { status: 200 });
  } });
  let oracleLog: string;
  try {
    const child = Bun.spawn([node, runtime, 'install', configPath, String(oracleIndex), 'oracle', new URL('/fanout-oracle', server.url).href], {
      cwd: physical, env, stdout: 'pipe', stderr: 'pipe', signal: AbortSignal.timeout(45_000), windowsHide: true,
    });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    assert.equal(code, 0, `Independent physical npm/compile/test oracle failed:\n${stdout}\n${stderr}`);
    oracleLog = stdout;
  } finally { await server.stop(true); }
  assert.equal(oracleArrivals, 1, 'Physical npm did not execute the real package lifecycle');
  const oracle = inventory(physical);
  const payload = pickFile(oracle, `${dependencyRoot}/shared.bin`);
  assert.equal(payload.bytes, payloadBytes);
  assert.equal(payload.sha256, payloadSha256);
  assert.deepEqual(pickFile(oracle, `${output}/shared-copy.bin`), { ...payload, path: `${output}/shared-copy.bin` });
  const sidecars = (index: number) => [file(`${output}/branch.txt`, `installed-offline-v1:${marker(index)}\n`),
    file(`${output}/slot-${slot(index)}.txt`, `independent-slot-${slot(index)}\n`)];
  for (const row of sidecars(oracleIndex)) assert.deepEqual(pickFile(oracle, row.path), row);
  const allShared = oracle.files.filter(row => row.path !== `${output}/branch.txt` && row.path !== `${output}/slot-00.txt`);
  const expected = (index: number) => summarize([...allShared, ...sidecars(index)]);
  assert.deepEqual(oracle, expected(oracleIndex));
  const oracleBuild = parseBuild(oracleLog, physical, oracleIndex, node, compiler, oracle);
  const oracleInstall = markedJson(oracleLog, 'VFS_FANOUT_INSTALL ');
  assert.equal(oracleInstall.npmExit, 0);
  assert.equal(oracleInstall.archiveSha256, archiveSha256);
  assert.equal(oracleInstall.lockSha256, lockSha256);
  assert.equal(oracleInstall.payloadSha256, payloadSha256);
  const oracleCache = inspectCache(oracleInstall.cache, cachePath(oracleIndex, 'oracle'), scratch, archiveSha256);
  const binaries = await Promise.all([...new Set([node, ...npm, compiler, go, gopls])].map(async requested => {
    const resolved = realpathSync.native(requested);
    return { requested, resolved, ...await digestFile(resolved) };
  }));
  const evidence = { archiveSha256, archiveBytes: archiveBytes.length, payloadSha256, payloadBytes, lockSha256,
    inputsSha256: sha256(JSON.stringify({ sources, lockSha256, archiveSha256 })),
    npm, node, compiler, nodeVersion, npmVersion, compilerVersion, goVersion, goplsVersion, goEnv, binaries,
    oracle: { root: physical, ...oracle, ...oracleCache, manifestSha256: sha256(JSON.stringify(oracle)), build: oracleBuild, install: oracleInstall } };
  h.evidence.note('fanout-physical-offline-oracle', { ...evidence, output: oracleLog });
  const command = (action: string, index: number) => `${shellPath(node)} ${runtime} ${action} ${shellPath(configPath)} ${Number(slot(index))}`;

  return {
    evidence,
    privateRoots: [privateRoot],
    dependencyPath: `${dependencyRoot}/shared.bin`,
    artifactPath: `${output}/branch.txt`,
    duplicatePath: `${output}/shared-copy.bin`,
    slotPath: (index: number) => `${output}/slot-${slot(index)}.txt`,
    cachePath,
    expected,
    install(index: number, phase: FanoutPhase, gate: URL): Step {
      assert.equal(gate.protocol, 'http:');
      assert.equal(gate.hostname, '127.0.0.1');
      return bash(`${command('install', index)} ${phase} ${shellQuote(gate.href)}`, `fanout-${index}-npm-${phase}`, 155);
    },
    release(index: number): Step {
      return bash(command('release', index), `fanout-${index}-release`);
    },
    async *tools(index: number, cwd: string) {
      const label = `fanout-${index}`;
      const ownMarker = marker(index);
      const search = (suffix: string) => call('grep', { path: '**/fanout_token.go', pattern: 'FANOUT_MARK_[A-Z0-9]+' }, `${label}-${suffix}`);
      const before = yield* native(search('grep-baseline'));
      assert.doesNotMatch(before, unresolved);
      assert.match(before, /fanout_token\.go/);
      assert.deepEqual([...new Set(before.match(/FANOUT_MARK_[A-Z0-9]+/g))], [seedMarker]);
      yield* native(wireEdit(sourceFile, seedMarker, ownMarker, `${label}-native-source-edit`));
      const reference = `fanout_slot_${slot(index)}.go`;
      yield* native(wireWrite(reference, `package fanout\n\nconst FanoutSlot${slot(index)} = FanoutTag\n`, `${label}-native-reference-write`));
      const after = yield* native(search('grep-branch'));
      assert.doesNotMatch(after, unresolved);
      assert.match(after, /fanout_token\.go/);
      assert.deepEqual([...new Set(after.match(/FANOUT_MARK_[A-Z0-9]+/g))], [ownMarker]);
      const query = (action: 'definition' | 'references') => call('lsp', { action, file: useFile, line: 3, symbol: 'FanoutTag' }, `${label}-lsp-${action}`);
      const definition = yield* native(query('definition'));
      assert.doesNotMatch(definition, unresolved);
      assert(definition.includes(sourceFile), `${label}: definition did not resolve to the mounted source: ${definition}`);
      const references = yield* native(query('references'));
      assert.doesNotMatch(references, unresolved);
      assert(references.includes(useFile) && references.includes(reference), `${label}: branch references incomplete: ${references}`);
      assert.deepEqual([...new Set(references.match(/fanout_slot_\d{2}\.go/g))], [reference], 'Native gopls found another group’s reference');
      const buildText = yield* native(bash(command('build', index), `${label}-native-compiler-test`, 65));
      const build = parseBuild(buildText, cwd, index, node, compiler, expected(index));
      h.evidence.note('fanout-native-build', { index, ...build });
    },
    verifyInstall(text: string, cwd: string, index: number, phase: FanoutPhase) {
      const report = markedJson(text, 'VFS_FANOUT_INSTALL ');
      assert.equal(report.index, index);
      assert.equal(report.phase, phase);
      assert.equal(report.npmExit, 0);
      assert.equal(relative(cwd, string(report.cwd)), '');
      assert.equal(relative(join(cwd, app), string(report.app)), '');
      assert.equal(relative(join(cwd, dependencyRoot, 'index.cjs'), string(report.dependency)), '');
      assert.equal(relative(node, string(report.node)), '');
      assert.equal(report.npmVersion, npmVersion);
      assert.equal(report.compilerVersion, compilerVersion);
      assert.equal(report.lockSha256, lockSha256);
      assert.equal(report.archiveSha256, archiveSha256);
      assert.equal(report.payloadSha256, payloadSha256);
      for (const field of ['npmPid', 'lifecyclePid', 'lifecycleParentPid', 'runnerPid', 'gatePolls', 'lifecycleRss', 'runnerRss']) {
        const value = report[field];
        assert(typeof value === 'number' && Number.isSafeInteger(value) && value > 0, `Missing actual npm ${field}`);
      }
      assert.equal(new Set([report.npmPid, report.lifecyclePid, report.runnerPid]).size, 3);
      for (const field of ['gateMs', 'installMs', 'totalMs']) {
        const value = report[field];
        assert(typeof value === 'number' && Number.isFinite(value) && value > 0, `Missing actual npm ${field}`);
      }
      if (phase === 'reinstall') {
        assert.deepEqual(report.before, { dependencySha256: payloadSha256, artifactSha256: pickFile(expected(index), `${output}/branch.txt`).sha256 });
        parseBuild(text, cwd, index, node, compiler, expected(index));
      } else assert.equal(report.before, null);
      const cache = inspectCache(report.cache, cachePath(index, phase), scratch, archiveSha256);
      assert(!inside(cwd, cache.cache), 'npm cache is inside the mounted workdir');
      const observed: FanoutInstall = { ...report, ...cache, index, phase, cwd, npmPid: Number(report.npmPid),
        lifecyclePid: Number(report.lifecyclePid), npmExit: 0 };
      h.evidence.note('fanout-native-install', observed);
      return observed;
    },
    async manifest(cwd: string, index: number): Promise<FanoutManifest> {
      const actual = inventory(cwd, expected(index));
      h.evidence.note('fanout-mounted-manifest', { cwd, index, ...actual });
      return actual;
    },
  };
}
