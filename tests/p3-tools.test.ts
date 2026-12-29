import { expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { command, errno, live, modes, refusal, withUnixWorkspace } from './p3-unix-fixture.ts';

const variant = 'src/variant.ts';
const extra = 'src/証拠.txt';
const pattern = 'p3-probe-[a-z]+';

function setVariant(cwd: string, label: string) {
  writeFileSync(join(cwd, variant), `export const label = "${label}" as const;\n`);
  writeFileSync(join(cwd, extra), `${label}\n`);
}

async function workerValue(cwd: string): Promise<unknown> {
  // Web Worker.terminate() does not join the thread. Wait for a whole Bun
  // process to exit so mount teardown cannot race with its module loader.
  const source = `
    const worker = new Worker(${JSON.stringify(pathToFileURL(join(cwd, 'worker.ts')).href)});
    worker.onmessage = ({ data }) => {
      console.log(JSON.stringify(data));
      worker.terminate();
    };
    worker.onerror = ({ message }) => {
      console.error(message);
      process.exitCode = 1;
      worker.terminate();
    };
  `;
  const child = Bun.spawn([process.execPath, '--no-env-file', '-e', source], {
    cwd, stdout: 'pipe', stderr: 'pipe', signal: AbortSignal.timeout(8_000),
  });
  const [exit, stdout, stderr] = await Promise.allSettled([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  if (exit.status === 'rejected') throw exit.reason;
  if (stdout.status === 'rejected') throw stdout.reason;
  if (stderr.status === 'rejected') throw stderr.reason;
  if (exit.value !== 0 || !stdout.value) {
    throw new Error(`Bun Worker did not read its mounted module: ${cwd} (exit ${exit.value})\n${stderr.value}`);
  }
  return JSON.parse(stdout.value);
}

async function joinProbes<T>(probes: Promise<T>[]): Promise<T[]> {
  const outcomes = await Promise.allSettled(probes);
  const failures: unknown[] = [];
  const values: T[] = [];
  for (const outcome of outcomes) {
    if (outcome.status === 'rejected') failures.push(outcome.reason);
    else values.push(outcome.value);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length) throw new AggregateError(failures, `Mounted tool probes failed: ${failures.map(String).join('; ')}`);
  return values;
}

live.each(modes)('%s: native grep, subprocess TypeScript and Node, and Bun Worker read the intended live branch', async mode => {
  const node = Bun.which('node');
  if (!node) throw new Error('The P3 tool acceptance requires Node on PATH for the repo-pinned TypeScript CLI and its emitted JavaScript.');
  const compiler = fileURLToPath(import.meta.resolve('typescript/bin/tsc'));
  // Keep the platform-specific native addon outside skipped test collection.
  const { grep } = await import('@oh-my-pi/pi-natives');
  const rg = Bun.which('rg');
  if (!rg) console.warn(`P3 ${mode}: external rg probe not run; rg is not on PATH.`);
  if (typeof Worker === 'undefined') console.warn(`P3 ${mode}: Bun Worker probe not run; this runtime has no Worker.`);

  await withUnixWorkspace(mode, root => {
    mkdirSync(join(root, 'src'));
    setVariant(root, 'p3-probe-base');
    writeFileSync(join(root, 'src/entry.ts'), 'import { label } from "./variant";\nconsole.log(label);\n');
    writeFileSync(join(root, 'worker.ts'), 'import { label } from "./src/variant";\npostMessage(label);\n');
    writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({
      compilerOptions: {
        target: 'ES2022', module: 'CommonJS', rootDir: 'src', types: [], strict: true, declaration: true, noEmitOnError: true,
      },
      include: ['src/*.ts'],
    }));
  }, async ({ workspace, baseline, folder, mount }) => {
    const [a, same, b] = await joinProbes([
      workspace.openView('alpha', 1), workspace.openView('alpha', 1), workspace.openView('beta', 1),
    ]);
    const alpha = 'p3-probe-alpha';
    const beta = 'p3-probe-beta';
    const updated = 'p3-probe-updated';
    setVariant(a.cwd, alpha);
    setVariant(b.cwd, beta);

    async function verifyTools(cwd: string, label: string) {
      const expected = [`${variant}:1:export const label = "${label}" as const;`, `${extra}:1:${label}`].sort();
      const results = await grep({ path: cwd, pattern, gitignore: false, hidden: true, followLinks: false });
      expect(results.matches.map(row => `${row.path}:${row.lineNumber}:${row.line}`).sort()).toEqual(expected);
      expect(results.totalMatches).toBe(expected.length);
      expect(results.limitReached).not.toBe(true);
      if (rg) {
        const text = command([rg, '--no-config', '--hidden', '--no-ignore', '--line-number', '--with-filename',
          '--no-heading', '--color', 'never', '-e', pattern, 'src'], cwd);
        expect(text.trimEnd().split('\n').sort()).toEqual(expected);
      }
      const out = mkdtempSync(join(folder, 'build-'));
      command([node!, compiler, '--project', 'tsconfig.json', '--outDir', out], cwd);
      expect(command([node!, join(out, 'entry.js')], cwd)).toBe(`${label}\n`);
      expect(readFileSync(join(out, 'variant.d.ts'), 'utf8')).toMatch(new RegExp(`^export declare const label\\s*[:=]\\s*"${label}";\\s*$`));
      if (typeof Worker !== 'undefined') expect(await workerValue(cwd)).toBe(label);
    }

    expect(same).toEqual(a);
    await joinProbes([verifyTools(same.cwd, alpha), verifyTools(b.cwd, beta)]);
    const point = await workspace.checkpoint('alpha');
    const frozen = await workspace.snapshotRoot!('build-candidate', point.changes);
    setVariant(a.cwd, updated);
    await verifyTools(a.cwd, updated);
    await verifyTools(frozen.cwd, alpha);
    expect(readFileSync(join(baseline.root, variant), 'utf8')).toContain('p3-probe-base');

    const saved = await workspace.checkpoint('alpha');
    await workspace.close();
    const replacement = await mount(2);
    const restored = await replacement.openView('alpha', 2, saved.id);
    expect(restored.rootIdentity).not.toBe(a.rootIdentity);
    await verifyTools(restored.cwd, updated);
  });
}, 60_000);

live.each(modes)('%s: missing dependency bytes cannot fall back to the live tree or give a false clean checkpoint', async mode => {
  // Keep the platform-specific native addon outside skipped test collection.
  const { grep } = await import('@oh-my-pi/pi-natives');
  const dep = 'node_modules/fault-fixture';
  const available = `${dep}/available.txt`, broken = `${dep}/broken.txt`;
  const installed = 'native-fault-probe broken\n';
  const replacement = 'native-fault-probe replaced in the real worktree\n';
  await withUnixWorkspace(mode, root => {
    mkdirSync(join(root, dep), { recursive: true });
    writeFileSync(join(root, available), 'native-fault-probe available\n');
    writeFileSync(join(root, broken), installed);
  }, async ({ baseline, workspace, crash }) => {
    const [a, b] = await Promise.all([
      workspace.openView('affected', 1, undefined, false, crypto.randomUUID()),
      workspace.openView('healthy', 1),
    ]);
    const [before] = await workspace.inspect('affected', [broken]);
    const object = baseline.entries.find(entry => entry.path === broken)!.object!;
    const storage = join(baseline.root, '.omp', 'conductor');
    {
      using catalog = new Database(join(storage, 'objects.db'), { readwrite: true, strict: true });
      const row = catalog.query<{ body: Uint8Array }, [string]>('SELECT body FROM content_objects WHERE digest=? AND kind=1').get(object);
      expect(Buffer.from(row!.body).toString()).toBe(installed);
      // A valid but unregistered old loose copy must not mask the missing authoritative row.
      writeFileSync(join(storage, 'objects', object), row!.body, { flag: 'wx' });
      expect(catalog.run('DELETE FROM content_objects WHERE digest=? AND kind=1', [object]).changes).toBe(1);
    }

    writeFileSync(join(baseline.root, broken), replacement);
    // Names and stat remain available even though the catalog cannot serve the file body.
    expect(readdirSync(join(a.cwd, dep)).sort()).toEqual(['available.txt', 'broken.txt']);
    expect(lstatSync(join(a.cwd, broken)).size).toBe(Buffer.byteLength(installed));
    const ready = (await workspace.status()).views.affected;
    expect(ready.proof).toMatchObject({ group: 'affected', checkpointId: a.proof?.checkpointId });
    expect(ready.ioFault).toBeUndefined();

    errno(() => readFileSync(join(a.cwd, broken)), 'EIO', 'ENOENT', 'ESTALE');
    const status = await workspace.status();
    const fault = status.views.affected.ioFault;
    expect(fault).toMatchObject({ operation: 'read', fileId: before!.fileId, offset: '0' });
    expect(fault!.seq).toBeGreaterThan(0);
    expect(fault!.length).toBeGreaterThanOrEqual(Buffer.byteLength(installed));
    expect(status.views.affected.proof).toBeUndefined();
    expect(status.views.healthy.ioFault).toBeUndefined();

    // Native search may fail outright or report only the paths it managed to read.
    // Neither result is evidence that the unread file has no match.
    const result = await grep({ path: join(a.cwd, dep), pattern: 'native-fault-probe', followLinks: false, gitignore: false }).catch(() => undefined);
    if (result) expect(result.matches.map(match => match.path)).toEqual(['available.txt']);
    expect(readFileSync(join(baseline.root, broken), 'utf8')).toBe(replacement);
    await refusal(workspace.inspect('affected', [available]), 'WORKSPACE_IO_FAULT');
    await refusal(workspace.checkpoint('affected'), 'WORKSPACE_IO_FAULT');
    expect(readFileSync(join(b.cwd, available), 'utf8')).toBe('native-fault-probe available\n');
    expect(await workspace.checkpoint('healthy')).toMatchObject({ changes: [] });
    // A poisoned branch must not become a clean shutdown receipt.
    await refusal(workspace.close(), 'WORKSPACE_IO_FAULT');
    await crash(workspace, status);
  });
}, 45_000);

live('an attested empty file with a missing sealed body fails its first readable open', async () => {
  const name = 'sealed-empty.txt';
  await withUnixWorkspace('local', root => {
    writeFileSync(join(root, name), '');
  }, async ({ baseline, workspace, crash }) => {
    const { object } = baseline.entries.find(entry => entry.path === name)!;
    {
      using catalog = new Database(join(baseline.root, '.omp', 'conductor', 'objects.db'), { readwrite: true, strict: true });
      expect(catalog.run('DELETE FROM content_objects WHERE digest=? AND kind=1 AND size=0', [object!]).changes).toBe(1);
    }
    const opened = await workspace.openView('empty', 1, undefined, false, crypto.randomUUID());
    const namePath = join(opened.cwd, name);
    const [entry] = await workspace.inspect('empty', [name]);
    expect(entry).toMatchObject({ size: 0 });
    expect(opened.proof).toMatchObject({ group: 'empty', generation: 1, seq: 0 });
    expect(readdirSync(opened.cwd)).toContain(name);
    expect(lstatSync(namePath).size).toBe(0);
    const before = (await workspace.status()).views.empty;
    expect(before.proof).toEqual(opened.proof);
    expect(before.ioFault).toBeUndefined();

    errno(() => {
      const fd = openSync(namePath, 'r');
      try { readSync(fd, Buffer.alloc(1), 0, 1, 0); } finally { closeSync(fd); }
    }, 'EIO');
    const status = await workspace.status();
    const fault = status.views.empty.ioFault;
    expect(fault).toMatchObject({ operation: 'read', fileId: entry!.fileId, offset: '0', length: 0 });
    expect(fault!.seq).toBeGreaterThan(0);
    expect(status.views.empty.proof).toBeUndefined();
    await refusal(workspace.close(), 'WORKSPACE_IO_FAULT');
    await crash(workspace, status);
  });
}, 20_000);
