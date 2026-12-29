import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync,
  renameSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { beginOperation, endOperation } from '../src/collaboration/contributions.ts';
import { syncConsumers } from '../src/collaboration/sync.ts';
import { WorkspaceOwner } from '../src/host/dispatch.ts';
import { bindAttempt, closeAttempt, createPlanGroup, startAttempt } from '../src/planning/plan.ts';
import { reconcileRealInputs } from '../src/publication/external-input.ts';
import { captureRealImages, knownRealImages } from '../src/publication/real-files.ts';
import { realInputs } from '../src/storage/input-history.ts';
import { openWorkspaceStore } from '../src/storage/workspace-store.ts';
import { recoverGroup } from '../src/workspace/checkpoints.ts';
import type { Workspace } from '../src/workspace/workspace.ts';
import { beginExecution } from './execution-fixture.ts';
import { posixP2, waitForReleasedWriters } from './p2-recovery-fixture.ts';
import { assertProjection, contentChanges, enumerate, pathIndexRepository } from './path-index-fixture.ts';

const live = test.skipIf(process.env.OMP_CONDUCTOR_LIVE !== '1' || (process.platform !== 'win32' && !posixP2));
const mode = process.env.OMP_CONDUCTOR_TEST_MODE === 'local' ? 'local' : 'isolated';
const name = 'fixture-dependency';
const modules = 'node_modules';
const dep = `${modules}/${name}`;
const lib = `${dep}/lib`;
const payload = `${dep}/payload.bin`;
const entry = 'src/entry.ts';
const declaration = `${lib}/index.d.ts`;
const installed = (version: number) => `${lib}/installed-v${version}.txt`;
const original = Buffer.alloc(32_769, 0x78);
const label = (version: number) => `dependency-probe-v${version}`;
const js = (version: number) => `exports.label = "${label(version)}";\n`;
const types = (version: number) => `export declare const label: "${label(version)}";\n`;
const casing = (version: number) => version === 1 ? 'PackageName.txt' : 'packagename.txt';
const listing = (version: number) => ['index.d.ts', 'index.js', `installed-v${version}.txt`, casing(version)].sort();

function packageFiles(root: string, version: number) {
  mkdirSync(join(root, 'lib'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({
    name, version: `${version}.0.0`, main: 'lib/index.js', types: 'lib/index.d.ts',
  }));
  writeFileSync(join(root, 'lib/index.js'), js(version));
  writeFileSync(join(root, 'lib/index.d.ts'), types(version));
  writeFileSync(join(root, 'history.txt'), `historical dependency contents ${version}\n`);
  writeFileSync(join(root, 'lib', `installed-v${version}.txt`), `${label(version)}\n`);
  writeFileSync(join(root, 'lib', casing(version)), `${label(version)}\n`);
  writeFileSync(join(root, 'payload.bin'), original);
}

test('a dependency prefix reinstalled during a point scan cannot confirm a subtree deletion', async () => {
  const marker = 'scan-marker.txt';
  using repo = pathIndexRepository({ [marker]: 'stable\n' });
  const { root } = repo;
  packageFiles(join(root, dep), 1);
  const store = openWorkspaceStore(root, mode);
  try {
    const baseline = prepareBaseline(root);
    store.start('Verify concurrent dependency prefix recreation');
    const lease = store.claimCoordinator('dependency-prefix');
    store.setBaseline(baseline, lease);
    const known = knownRealImages(new Map(baseline.entries.map(file => [file.path, file])), undefined, baseline.diskIdentities);
    rmSync(join(root, modules), { recursive: true });
    let recreated = false;
    const sample = await captureRealImages(baseline, known, new Set(), {
      paths: [installed(1), marker],
      scan: { id: crypto.randomUUID(), assertAuthority: () => store.assertLease(lease), observed(_bytes, complete) {
        if (!complete || recreated) return;
        recreated = true;
        packageFiles(join(root, dep), 2);
      } },
    });
    expect(recreated).toBe(true);
    expect(sample.issues).toMatchObject([{ path: modules, retry: true }]);
    expect([...sample.images.keys()]).toEqual([marker]);
    await reconcileRealInputs(store, { lease });
    assertProjection(root, store, enumerate(root, { bytes: true }), { reverseIdentities: true });
    repo.checkGit();
    store.releaseCoordinator(lease);
  } finally { store.close(); }
});

type LanguageResponse = { type: string; request_seq: number; success: boolean; body: unknown };

async function verifyLanguageService(node: string, server: string, views: readonly (readonly [cwd: string, version: number | null])[]) {
  const child = Bun.spawn([node, server, '--disableAutomaticTypingAcquisition', '--noGetErrOnBackgroundUpdate'], {
    cwd: views[0]![0], stdin: 'pipe', stdout: 'pipe', stderr: 'inherit', windowsHide: true, signal: AbortSignal.timeout(10_000),
  });
  const pending = new Map<number, (body: unknown) => void>();
  let seq = 0;
  function send(command: string, args: object, check?: (body: unknown) => void) {
    const id = ++seq;
    if (check) pending.set(id, check);
    child.stdin.write(JSON.stringify({ seq: id, type: 'request', command, arguments: args }) + '\n');
  }
  try {
    for (const [cwd, version] of views) {
      const file = join(cwd, entry);
      send('open', { file, projectRootPath: cwd });
      send('semanticDiagnosticsSync', { file }, body => {
        if (version === null) expect(body).toMatchObject([{ code: 2307 }]);
        else expect(body).toEqual([]);
      });
      if (version !== null) send('quickinfo', { file, line: 2, offset: 14 }, body => {
        expect(body).toMatchObject({ displayString: `const resolved: "${label(version)}"` });
      });
    }
    child.stdin.flush();
    const stream = child.stdout.getReader();
    const decoder = new TextDecoder();
    let buffered = '';
    try {
      while (pending.size) {
        const { done, value } = await stream.read();
        if (done) throw new Error('TypeScript server closed before replying to the dependency probes.');
        const lines = (buffered + decoder.decode(value, { stream: true })).split('\n');
        buffered = lines.pop()!;
        for (const line of lines) {
          if (!line.startsWith('{')) continue; // tsserver sends one JSON line per Content-Length header.
          const response = JSON.parse(line) as LanguageResponse;
          const check = response.type === 'response' && pending.get(response.request_seq);
          if (!check) continue;
          expect(response.success).toBe(true);
          check(response.body);
          pending.delete(response.request_seq);
        }
      }
    } finally { stream.releaseLock(); }
  } finally {
    child.stdin.end();
    await child.exited;
  }
}

function pinDirectory(node: string, path: string) {
  // Bun's Dir opens by pathname on its first read. Node/libuv opens an OS
  // directory handle eagerly, so this child can wait without reading any names.
  const child = Bun.spawn([node, '-e', `
    const { opendirSync } = require('node:fs');
    const dir = opendirSync(process.argv[1]);
    process.stdin.once('end', () => {
      const names = [];
      try {
        for (let entry; (entry = dir.readSync());) names.push(entry.name);
      } finally { dir.closeSync(); }
      process.stdout.write(JSON.stringify(names.sort()));
    });
    process.stdin.resume();
    process.stdout.write('1');
  `, path], { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit', windowsHide: true, signal: AbortSignal.timeout(15_000) });
  const output = child.stdout.getReader();
  return {
    async ready() {
      expect((await output.read()).value).toEqual(Uint8Array.of(49));
    },
    async names() {
      child.stdin.end();
      const decoder = new TextDecoder();
      let text = '';
      for (;;) {
        const { done, value } = await output.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
      expect(await child.exited).toBe(0);
      return JSON.parse(text + decoder.decode()) as string[];
    },
    async [Symbol.asyncDispose]() {
      output.releaseLock();
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await child.exited;
    },
  };
}

live(`${mode}: ignored npm inputs remain versioned across mounted tool use, replacement, and reinstall`, async () => {
  const node = Bun.which('node');
  const npmShim = Bun.which('npm');
  if (!node || !npmShim) throw new Error('The dependency lifecycle fixture requires Node and npm on PATH.');
  // A POSIX npm may be a shell shim; execute it with its own interpreter.
  const npm = process.platform === 'win32' ? [node, join(dirname(npmShim), 'node_modules/npm/bin/npm-cli.js')] as const : [npmShim] as const;
  const compiler = fileURLToPath(import.meta.resolve('typescript/bin/tsc'));
  const server = fileURLToPath(import.meta.resolve('typescript/lib/tsserver.js'));
  // Unsupported hosts still collect the skipped test without loading the native addon.
  const { grep } = await import('@oh-my-pi/pi-natives');
  using repo = pathIndexRepository({
    'package.json': JSON.stringify({ name: 'dependency-consumer', version: '1.0.0', private: true }),
    [entry]: `import { label } from '${name}';\nexport const resolved = label;\nconsole.log(resolved);\n`,
    'tsconfig.json': JSON.stringify({ compilerOptions: {
      target: 'ES2022', module: 'CommonJS', strict: true, types: [], declaration: true, noEmitOnError: true,
    }, include: [entry] }),
  });
  const { root } = repo;
  const scratch = mkdtempSync(join(dirname(root), 'dependency-tools-'));
  const run = (args: string[], cwd: string, env = process.env) =>
    execFileSync(node, args, { cwd, env, encoding: 'utf8', timeout: 10_000, windowsHide: true });
  const localPackage = join(scratch, name);
  const emptyUser = join(scratch, 'user.npmrc'), emptyGlobal = join(scratch, 'global.npmrc');
  const [npmExe, ...npmArgs] = npm;
  const install = () => execFileSync(npmExe, [...npmArgs, 'install', '--prefix', root, '--offline', '--ignore-scripts', '--install-links',
    '--no-save', '--no-package-lock', '--no-audit', '--no-fund', '--userconfig', emptyUser, '--globalconfig', emptyGlobal,
    '--cache', join(scratch, 'npm-cache'), localPackage], { cwd: root, encoding: 'utf8', timeout: 10_000, windowsHide: true });
  let workspace: Workspace | undefined;
  let oldFd: number | undefined;
  const store = openWorkspaceStore(root, mode);
  try {
    writeFileSync(emptyUser, '');
    writeFileSync(emptyGlobal, '');
    packageFiles(localPackage, 1);
    install();
    expect(lstatSync(join(root, dep)).isDirectory()).toBe(true); // npm installed bytes, not a link to the package source.
    repo.checkGit(); // The entire installation is ignored by Git.

    const baseline = prepareBaseline(root);
    store.start('Verify versioned dependency trees in real mounts');
    const lease = store.claimCoordinator('dependency-fixture');
    store.setBaseline(baseline, lease);
    const assigned = store.mutate(board => {
      createPlanGroup(board, 'editor', { memberNames: ['DependencyEditor'] });
      createPlanGroup(board, 'reader').state = 'active';
      return beginExecution(board, { name: 'DependencyEditor', parentSid: lease.session });
    }, lease);
    const mounted = workspace = await new WorkspaceOwner(store, root, lease, 'DependencyCoordinator', 'Main').ensureProvider();
    const editor = await recoverGroup(store, mounted, 'editor');
    const reader = await recoverGroup(store, mounted, 'reader');
    const attempt = store.mutate(board => bindAttempt(board,
      startAttempt(board, assigned, editor.cwd, editor.rootIdentity), 'dependency-editor'), lease);
    expect(new Set([root, editor.cwd, reader.cwd]).size).toBe(3);
    await reconcileRealInputs(store, { lease });
    let oracle = enumerate(root, { bytes: true });
    assertProjection(root, store, oracle, { reverseIdentities: true });

    async function verify(cwd: string, version: number, compile = false) {
      expect(readdirSync(join(cwd, lib)).sort()).toEqual(listing(version));
      expect(readFileSync(join(cwd, lib, 'index.js'), 'utf8')).toBe(js(version));
      expect(readFileSync(join(cwd, lib, 'index.d.ts'), 'utf8')).toBe(types(version));
      expect(readFileSync(join(cwd, payload))).toEqual(original);
      if (!compile) return;
      for (let repeat = 0; repeat < 2; repeat++) {
        const hits = await grep({ path: join(cwd, lib), pattern: 'dependency-probe-v[0-9]+', gitignore: false, followLinks: false });
        expect(hits.totalMatches).toBe(listing(version).length);
        expect(hits.limitReached).not.toBe(true);
        expect(hits.matches.map(hit => hit.path).sort()).toEqual(listing(version));
        expect(hits.matches.every(hit => hit.line.includes(label(version)))).toBe(true);
      }
      const out = mkdtempSync(join(scratch, 'compiled-'));
      run([compiler, '--project', 'tsconfig.json', '--outDir', out], cwd);
      expect(readFileSync(join(out, 'entry.d.ts'), 'utf8').trim()).toBe(`export declare const resolved: "${label(version)}";`);
      expect(run([join(out, 'entry.js')], cwd, { ...process.env, NODE_PATH: join(cwd, modules) }).trim()).toBe(label(version));
    }

    await verify(editor.cwd, 1, true);
    await verify(reader.cwd, 1, true);
    async function verifyMembership(version: 1 | 2 | null) {
      for (const [group, cwd] of [['editor', editor.cwd], ['reader', reader.cwd]] as const) {
        const found = await mounted.inspect(group, [modules, lib, payload, installed(1), installed(2)]);
        if (version === null) expect(found).toEqual([null, null, null, null, null]);
        else {
          expect(found.slice(0, 3)).toMatchObject([
            { mode: 0o040000, size: 0 }, { mode: 0o040000, size: 0 }, { mode: 0o100644, size: original.length },
          ]);
          expect(found[version === 1 ? 3 : 4]).toMatchObject({ mode: 0o100644, size: Buffer.byteLength(`${label(version)}\n`) });
          expect(found[version === 1 ? 4 : 3]).toBeNull();
        }
        expect(existsSync(join(cwd, modules))).toBe(version !== null);
        for (const candidate of [1, 2]) expect(existsSync(join(cwd, installed(candidate)))).toBe(version === candidate);
      }
    }
    await verifyMembership(1);
    const old = await mounted.snapshotRoot!('installed-v1', []);
    oldFd = openSync(join(reader.cwd, lib, 'index.js'), 'r');

    async function editDependency(byte: number, version: number) {
      const call = crypto.randomUUID();
      await beginOperation(store, mounted, attempt, call, [payload, declaration]);
      const fd = openSync(join(editor.cwd, payload), 'r+');
      try { expect(writeSync(fd, Buffer.of(byte), 0, 1, 16_384)).toBe(1); }
      finally { closeSync(fd); }
      writeFileSync(join(editor.cwd, declaration), types(version));
      await waitForReleasedWriters(mounted, 'editor');
      expect((await endOperation(store, mounted, attempt, call, true)).status).toBe('succeeded');
    }
    await editDependency(0x79, 9);
    const edited = Buffer.from(original);
    edited[16_384] = 0x79;
    expect(readFileSync(join(editor.cwd, payload))).toEqual(edited);
    expect(readFileSync(join(editor.cwd, declaration), 'utf8')).toBe(types(9));
    for (const cwd of [reader.cwd, old.cwd, root]) {
      expect(readFileSync(join(cwd, payload))).toEqual(original);
      expect(readFileSync(join(cwd, declaration), 'utf8')).toBe(types(1));
    }
    await verifyLanguageService(node, server, [[editor.cwd, 9], [reader.cwd, 1]]);
    await editDependency(0x78, 1);
    store.mutate(board => closeAttempt(board, attempt, 'interrupt', 'Completed isolated dependency edit probe.'), lease);

    async function confirmInstallChange(stalePath: string) {
      const previous = store.read((board, db) => realInputs(db, board).at(-1)?.revision);
      const next = enumerate(root, { bytes: true });
      const changed = contentChanges(oracle, next);
      expect(changed).toContain(`${lib}/index.js`);
      // A coalesced notification can name only a retired leaf, not the affected prefix.
      await reconcileRealInputs(store, { lease, paths: [stalePath] });
      const last = store.read((board, db) => realInputs(db, board).at(-1)!);
      expect(last.previousRev).toBe(previous ?? baseline.tree);
      expect(last.files.map(file => file.path).sort()).toEqual(changed);
      expect(last.writebackId).toBeUndefined();
      assertProjection(root, store, next, { reverseIdentities: true });
      oracle = next;
      await syncConsumers(store, mounted, { lease });
    }

    const replacement = join(scratch, 'replacement');
    const removed = join(scratch, 'removed');
    packageFiles(join(replacement, name), 2);
    await using oldDirectory = pinDirectory(node, join(reader.cwd, lib));
    await oldDirectory.ready();
    renameSync(join(root, modules), removed);
    renameSync(replacement, join(root, modules));
    rmSync(removed, { recursive: true });
    await confirmInstallChange(installed(1));
    expect(await oldDirectory.names()).toEqual(listing(1));
    await verifyMembership(2);
    await verify(editor.cwd, 2);
    await verify(reader.cwd, 2, true);
    await verifyLanguageService(node, server, [[editor.cwd, 2], [reader.cwd, 2], [old.cwd, 1]]);
    const v2 = await mounted.snapshotRoot!('installed-v2', (await mounted.checkpoint('reader')).changes);
    const held = Buffer.alloc(Buffer.byteLength(js(1)));
    function checkOldReader(fd: number) {
      expect(readSync(fd, held, 0, held.length, 0)).toBe(held.length);
      expect(held.toString()).toBe(js(1));
    }
    checkOldReader(oldFd);
    // Open an old file outside the subtree visited by the search and compiler probes.
    expect(readFileSync(join(old.cwd, dep, 'history.txt'), 'utf8')).toBe('historical dependency contents 1\n');

    rmSync(join(root, modules), { recursive: true });
    await confirmInstallChange(installed(2));
    await verifyMembership(null);
    await verifyLanguageService(node, server, [[reader.cwd, null], [v2.cwd, 2]]);
    expect(readFileSync(join(v2.cwd, lib, 'index.js'), 'utf8')).toBe(js(2));

    install();
    await confirmInstallChange(installed(2));
    await verifyMembership(1);
    await verify(editor.cwd, 1);
    await verify(reader.cwd, 1, true);
    await verifyLanguageService(node, server, [[editor.cwd, 1], [reader.cwd, 1], [v2.cwd, 2]]);
    checkOldReader(oldFd);
    expect(readFileSync(join(v2.cwd, dep, 'history.txt'), 'utf8')).toBe('historical dependency contents 2\n');
    expect(readdirSync(join(v2.cwd, lib)).sort()).toEqual(listing(2));
    repo.checkGit();
    closeSync(oldFd);
    oldFd = undefined;
    const { instance } = await mounted.status();
    await mounted.close();
    workspace = undefined;
    store.clearProvider(lease, instance);
    store.releaseCoordinator(lease);
  } finally {
    try {
      if (oldFd !== undefined) closeSync(oldFd);
      if (workspace) await workspace.close();
    } finally {
      store.close();
      rmSync(scratch, { recursive: true, force: true });
    }
  }
}, 60_000);
