import { expect } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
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

async function workerValue(cwd: string) {
  const value = Promise.withResolvers<unknown>();
  const worker = new Worker(pathToFileURL(join(cwd, 'worker.ts')).href);
  // Bound a lost Worker startup without delaying the normal event-driven path.
  const deadline = AbortSignal.timeout(8_000);
  const expired = () => value.reject(new Error(`Bun Worker did not read its mounted module: ${cwd}`));
  deadline.addEventListener('abort', expired, { once: true });
  worker.onmessage = event => value.resolve(event.data);
  worker.onerror = event => value.reject(new Error(`Bun Worker failed to load its mounted module: ${event.message}`));
  try { return await value.promise; }
  finally { deadline.removeEventListener('abort', expired); worker.terminate(); }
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
    const [a, same, b] = await Promise.all([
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
    await Promise.all([verifyTools(same.cwd, alpha), verifyTools(b.cwd, beta)]);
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

live.each(modes)('%s: a real mounted read failure cannot masquerade as a complete native search or checkpoint', async mode => {
  // Keep the platform-specific native addon outside skipped test collection.
  const { grep } = await import('@oh-my-pi/pi-natives');
  await withUnixWorkspace(mode, root => {
    writeFileSync(join(root, 'available.txt'), 'native-fault-probe available\n');
    writeFileSync(join(root, 'broken.txt'), 'native-fault-probe broken\n');
  }, async ({ baseline, workspace, crash }) => {
    const [a, b] = await Promise.all([workspace.openView('affected', 1), workspace.openView('healthy', 1)]);
    const [before] = await workspace.inspect('affected', ['broken.txt']);
    const object = baseline.entries.find(entry => entry.path === 'broken.txt')!.object!;
    unlinkSync(join(baseline.root, '.omp', 'conductor', 'objects', object));

    // Native search may fail outright or report only the paths it managed to read.
    // Neither result is evidence that the unread file has no match.
    const result = await grep({ path: a.cwd, pattern: 'native-fault-probe', followLinks: false, gitignore: false }).catch(() => undefined);
    if (result) expect(result.matches.map(match => match.path)).toEqual(['available.txt']);
    errno(() => readFileSync(join(a.cwd, 'broken.txt')), 'EIO', 'ENOENT', 'ESTALE');
    const status = await workspace.status();
    const fault = status.views.affected.ioFault;
    expect(fault).toMatchObject({ operation: 'read', fileId: before!.fileId, offset: '0' });
    expect(fault!.seq).toBeGreaterThan(0);
    expect(fault!.length).toBeGreaterThan(0);
    expect(status.views.healthy.ioFault).toBeUndefined();
    await refusal(workspace.inspect('affected', ['available.txt']), 'WORKSPACE_IO_FAULT');
    await refusal(workspace.checkpoint('affected'), 'WORKSPACE_IO_FAULT');
    expect(readFileSync(join(b.cwd, 'available.txt'), 'utf8')).toBe('native-fault-probe available\n');
    expect(await workspace.checkpoint('healthy')).toMatchObject({ changes: [] });
    // A poisoned branch must not become a clean shutdown receipt.
    await refusal(workspace.close(), 'WORKSPACE_IO_FAULT');
    await crash(workspace, status);
  });
}, 45_000);
