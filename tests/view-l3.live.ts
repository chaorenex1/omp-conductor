// Opt-in: bun tests/view-l3.live.ts. Windows x64, MSVC + Windows SDK, cached
// TS language server. CFAPI serves local bytes only inside two new scratch dirs.
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';
import { cleanup, environment, launchArgs, response, type Step } from './view-driver.ts';

const members = ['Alpha', 'Beta'];
const text = (f: string) => readFileSync(f, 'utf8');
const seed = 'left=base\nright=base\n';
const mark = (id: string) => `candidate_${id}_610`;
const search: Step = { name: 'grep', args: { path: '.', pattern: 'needle_9247' } };
const nested: Step = { name: 'grep', args: { path: '**/*.txt', pattern: 'needle_9247' } };
const tools = (id: string): Step[] => [
  { name: 'glob', args: { path: 'plugins/*.cjs' } },
  search,
  { name: 'read', args: { path: 'shared.txt' } },
  { name: 'edit', args: { path: 'shared.txt', old_string: 'left=base', new_string: mark(id) } },
  { name: 'write', args: { path: 'value.ts', content: `export const value = "${mark(id)}" as const;\n` } },
  { name: 'read', args: { path: 'shared.txt' } },
  { name: 'bash', args: { command: 'node run.cjs', pty: false, timeout: 12 } },
  { name: 'lsp', args: { action: 'hover', file: 'check.ts', line: 2, symbol: 'inferred' } },
  nested,
  { name: 'glob', args: { path: '**/*.txt' } },
  { name: 'grep', args: { path: '.', pattern: mark(id) } },
];
export default function observe(pi: ExtensionAPI) {
  pi.on('before_provider_request', (e, ctx) => ({ ...e.payload as object, user: `l3:${ctx.agent.id}` }));
  pi.on('tool_result', (e, ctx) => appendFileSync(join(process.env.VIEW_PROBE_DIR!, 'native.jsonl'), JSON.stringify({
    member: ctx.agent.id, cwd: ctx.cwd, call: e.toolCallId, tool: e.toolName, error: e.isError,
    output: e.content.filter(b => b.type === 'text').map(b => b.text).join('\n').slice(0, 1800),
  }) + '\n'));
}

function compile(dir: string) {
  const vswhere = join(process.env['ProgramFiles(x86)']!, 'Microsoft Visual Studio/Installer/vswhere.exe');
  const vc = execFileSync(vswhere, ['-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
    '-find', 'VC\\Auxiliary\\Build\\vcvars64.bat'], { encoding: 'utf8' }).trim();
  assert(vc && existsSync(vc), 'MSVC Build Tools required');
  copyFileSync(join(import.meta.dir, 'view-l3-provider.cpp'), join(dir, 'provider.cpp'));
  writeFileSync(join(dir, 'build.cmd'), `@echo off\r\ncall "${vc}" >nul || exit /b 1\r\ncl /nologo /std:c++17 /EHsc /W4 /O2 provider.cpp\r\n`);
  execFileSync('cmd.exe', ['/d', '/c', 'build.cmd'], { cwd: dir, stdio: 'inherit', timeout: 30000 });
}

function fixture(dir: string) {
  writeFileSync(join(dir, 'fixture-only'), 'temporary');
  const files: Record<string, string | Buffer> = {
    'shared.txt': seed, 'cold.txt': 'offline_probe', 'plugins/a.cjs': `module.exports='first'`,
    'plugins/b.cjs': `module.exports='second'`, 'docs/unindexed.txt': 'needle_9247\n',
    'run.cjs': `const fs=require('node:fs'); const list=fs.readdirSync('plugins').sort().map(f=>require('./plugins/'+f));
console.log(list.join('+'),fs.readFileSync('shared.txt','utf8'));`,
    'tsconfig.json': '{}', 'value.ts': 'export const value = "baseline" as const;\n',
    'check.ts': 'import { value } from "./value";\nconst inferred = value;\nexport { inferred };\n',
    'patch.bin': Buffer.alloc(65536, 37), 'delete.txt': 'tombstone', 'move.txt': 'cold-move', 'replace.txt': 'before',
    'large.bin': Buffer.alloc(2 * 1024 * 1024 + 117, 0xa7), 'empty.txt': '',
  };
  for (let i = 0; i < 24; ++i) files[`lib/unit-${i}.txt`] = `${i}\n` + 'abcdefghijklmno\n'.repeat(512);
  files['lib/unit-23.txt'] += 'needle_9247\n';
  files['lib/deeper/third.txt'] = 'needle_9247\n';
  const base = join(dir, 'project');
  for (const [path, contents] of Object.entries(files)) {
    const dst = join(base, path);
    mkdirSync(join(dst, '..'), { recursive: true }); writeFileSync(dst, contents);
  }
  mkdirSync(join(base, 'empty-dir'));
  return files;
}

type Stats = { files: number; clean: number; onDisk: number; resident: number; ordinary: number;
  modified: number; requests: number; served: number; errors: number; trimmed: number };
async function native(dir: string, cli: string, inspect: (stage: string) => Promise<Stats[]>) {
  const profile = join(dir, 'profile');
  mkdirSync(profile);
  const cfg = (file: string, data: object) => writeFileSync(join(profile, file), JSON.stringify(data));
  cfg('lsp.json', { servers: { 'typescript-language-server': { command: Bun.which('node'), args: [cli, '--stdio'],
    fileTypes: ['.ts'], rootMarkers: ['tsconfig.json'], initOptions: { disableAutomaticTypingAcquisition: true,
      tsserver: { path: fileURLToPath(import.meta.resolve('typescript/lib/tsserver.js')) } } } } });
  cfg('config.yml', { modelRoles: { default: 'tprobe/driver', task: 'tprobe/driver', smol: 'tprobe/driver' },
    tools: { intentTracing: false }, edit: { mode: 'replace' }, lsp: { shared: false, diagnosticsOnWrite: false, diagnosticsOnEdit: false, formatOnWrite: false },
    task: { isolation: { enabled: false }, maxRecursionDepth: 2, workerThreads: 0, enableLsp: true, prewalk: false, completionProbe: false, pendingJobs: 'block' } });
  const count = new Map<string, number>();
  const gates = new Map<number, PromiseWithResolvers<void>>();
  let failure: unknown, done = false;
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 35, async fetch(req) {
    if (!req.url.endsWith('/chat/completions')) return new Response(null, { status: 404 });
    const { user } = await req.json() as { user?: string };
    if (!user?.startsWith('l3:')) return response('aux');
    const id = user.slice(3), n = count.get(id) ?? 0;
    count.set(id, n + 1);
    const call = `${id}_${n}`;
    try {
      if (id === 'Main') {
        if (n < 2) return response(call, n === 0 ? search : nested);
        if (n === 2) return response(call, { name: 'task', args: { context: 'Local L3 probe', tasks: members.map(name => ({
          name, agent: 'task', task: `Inspect ${name}`, solutionSpace: 'Execute the supplied sequence' })) } });
        if (!failure && members.some(m => (count.get(m) ?? 0) <= tools(m).length) && n < 14) return response(call, { name: 'wait', args: {} });
        done = true; return response(call);
      }
      assert(members.includes(id));
      if ([1, 2, 3, 5].includes(n)) {
        const gate = gates.get(n);
        if (gate) {
          try { if (n < 3) await inspect(n === 1 ? 'native-glob' : 'native-grep'); }
          finally { gate.resolve(); }
        } else {
          const first = Promise.withResolvers<void>(); gates.set(n, first);
          const timer = setTimeout(() => first.reject(Error(`native barrier ${n}`)), 18000);
          try { await first.promise; } finally { clearTimeout(timer); }
        }
      }
      return response(call, tools(id)[n]);
    } catch (err) { failure ??= err; return response(call); }
  }});
  cfg('models.yml', { providers: { tprobe: { baseUrl: `${server.url}v1`, api: 'openai-completions', auth: 'none',
    models: [{ id: 'driver', name: 'L3', contextWindow: 128000, maxTokens: 4096, supportsTools: true }] } } });
  const proc = Bun.spawn([...launchArgs(dir, import.meta.path), '--no-session'], { cwd: resolve(import.meta.dir, '..'),
    env: environment(dir, 'l3'), stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
  const errors = new Response(proc.stderr).text();
  const timeout = setTimeout(() => proc.kill(), 45000);
  try {
    let buffer = '';
    for await (const chunk of proc.stdout.pipeThrough(new TextDecoderStream())) {
      const lines = (buffer + chunk).split('\n'); buffer = lines.pop()!;
      for (const line of lines) {
        if (!line.startsWith('{')) continue;
        const frame = JSON.parse(line);
        if (frame.type === 'ready') proc.stdin.write(JSON.stringify({ id: 'start', type: 'prompt', message: 'L3' }) + '\n');
        if (frame.type === 'extension_ui_request') proc.stdin.write(JSON.stringify({ id: frame.id, type: 'extension_ui_response', cancelled: true }) + '\n');
        if (frame.type === 'prompt_result' && (done || failure || frame.status === 'error')) proc.stdin.end();
      }
    }
    assert.equal(await proc.exited, 0, (await errors).slice(-1200));
    if (failure) throw failure;
  } finally { clearTimeout(timeout); server.stop(true); if (proc.exitCode === null) proc.kill(); }
  const rows = text(join(dir, 'native.jsonl')).trim().split('\n').map(s => JSON.parse(s));
  for (const id of members) {
    const results = tools(id).map((tool, i) => {
      const row = rows.find(r => r.call === `${id}_${i}`);
      assert(row && row.tool === tool.name && !row.error && row.cwd === join(dir, id), JSON.stringify(row));
      return row.output as string;
    });
    assert.match(results[0], /a\.cjs/); assert.match(results[0], /b\.cjs/);
    for (const [index, control] of [[1, 'Main_0'], [8, 'Main_1']] as const) {
      const expected = rows.find(r => r.call === control);
      assert(expected && !expected.error);
      for (const file of ['unindexed.txt', 'unit-23.txt', 'third.txt']) {
        assert(expected.output.includes(file), expected.output);
        assert(results[index].includes(file), `${id}: ${file} differs from ${control}`);
      }
    }
    assert.equal(results[2].trim(), seed.trim());
    for (const i of [5, 6, 7]) assert(results[i].includes(mark(id)), results[i]);
    assert.match(results[6], /first\+second/);
    assert.match(results[9], /third\.txt/);
    assert.match(results[10], /shared\.txt/);
    assert.match(results[10], /value\.ts/);
  }
}

async function test(dir: string, evidence: string) {
  compile(dir);
  const files = fixture(dir);
  const { installServer } = await import('./view-lsp.live.ts');
  const cli = installServer(dir);
  const entries = (root: string) => readdirSync(root, { recursive: true, encoding: 'utf8' }).map(p => p.replaceAll('\\', '/')).sort();
  const base = join(dir, 'project'), names = entries(base);
  const report = (stage: string, data: unknown) => {
    const row = JSON.stringify({ stage, data }); console.log(row); appendFileSync(join(evidence, 'measurements.jsonl'), row + '\n');
  };
  report('baseline', { files: Object.keys(files).length, bytes: Object.values(files).reduce((sum, v) => sum + Buffer.byteLength(v), 0) });
  // Refuse source links before publishing either namespace; no eager copy fallback.
  const junction = join(base, 'redirect');
  symlinkSync(join(base, 'empty-dir'), junction, 'junction');
  try {
    const invalid = Bun.spawnSync([join(dir, 'provider.exe')], { cwd: dir });
    assert.equal(invalid.exitCode, 1);
    assert.match(invalid.stderr.toString(), /unsupported source reparse point/);
    for (const id of members) assert(!existsSync(join(dir, id)));
    report('unsupported-source', 'rejected before registration');
  } finally { unlinkSync(junction); }
  const { grep } = await import('@oh-my-pi/pi-natives');
  const searchTree = (id: string) => grep({ path: join(dir, id), pattern: 'needle_9247', gitignore: false, hidden: true, followLinks: false });
  const started = performance.now();
  const provider = Bun.spawn([join(dir, 'provider.exe')], { cwd: dir, stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' });
  async function* lines() {
    let buffer = '';
    for await (const chunk of provider.stdout.pipeThrough(new TextDecoderStream())) {
      const rows = (buffer + chunk).split('\n'); buffer = rows.pop()!;
      for (const row of rows) yield JSON.parse(row);
    }
  }
  const output = lines();
  async function command(stage: string, op = 'inspect'): Promise<Stats[]> {
    provider.stdin.write(op + '\n'); provider.stdin.flush();
    const { value } = await output.next();
    assert(Array.isArray(value) && value.length === 2, 'no pair of live views; no copy fallback');
    report(stage, value);
    return value;
  }
  function node(id: string, program: string) {
    const proc = Bun.spawn(['node', '-e', program], { cwd: join(dir, id), stdout: 'pipe', stderr: 'pipe', timeout: 12000 });
    return Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]).then(([code, out, err]) => {
      assert.equal(code, 0, `${id}: ${err}`); return out.trim();
    });
  }
  let connected = false;
  try {
    const start = await output.next();
    assert(start.value?.ready, 'CFAPI unavailable: reject L3 before launching any expert');
    connected = true;
    report('readyMs', +(performance.now() - started).toFixed(2));
    for (const id of members) assert.deepEqual(entries(join(dir, id)), names);
    const initial = await command('enumerated');
    for (const view of initial) {
      assert.equal(view.files, Object.keys(files).length); assert.equal(view.clean, view.files);
      assert.equal(view.onDisk + view.ordinary, 0, 'unexpected pre-copy');
    }
    await command('offline', 'disconnect');
    const outage = await node('Alpha', `const fs=require('fs');try{fs.readFileSync('cold.txt');process.exit(1)}catch(e){console.log(e.code)}`);
    report('offline-read-error', outage); assert(outage && outage !== 'ENOENT');
    const offlineSearch = await searchTree('Alpha');
    report('offline-native-search', { searched: offlineSearch.filesSearched, hits: offlineSearch.matches.length });
    assert(offlineSearch.filesSearched < Object.keys(files).length && !offlineSearch.matches.length);
    await command('online', 'connect');
    assert.equal(await node('Alpha', `console.log(require('fs').readFileSync('cold.txt','utf8'))`), 'offline_probe');
    const random = await Promise.all(members.map(id => node(id, `const fs=require('fs'), fd=fs.openSync('large.bin','r'), b=Buffer.alloc(89);
      if(fs.readSync(fd,b,0,89,1500000)!==89||!b.every(v=>v===167))process.exit(2); fs.closeSync(fd); console.log('range-ok')`)));
    assert.deepEqual(random, ['range-ok', 'range-ok']);
    const range = await command('range-read');
    // FULL hydrates the opened file, not its siblings. Alpha also read cold.txt.
    assert.equal(range[1].onDisk, files['large.bin'].length);
    assert.equal(range[0].onDisk, range[1].onDisk + files['cold.txt'].length);
    await command('evict-before-native', 'trim');
    const rg = Bun.spawnSync(['rg', '--files', '--hidden', '--no-ignore'], { cwd: join(dir, 'Alpha') });
    assert.equal(rg.exitCode, 0, rg.stderr.toString());
    const count = rg.stdout.toString().trim().split(/\r?\n/).length;
    assert.equal(count, Object.keys(files).length);
    report('rg-files', count);
    for (let n = 0; n < 4; n++) {
      const external = Bun.spawnSync(['rg', '--no-ignore', '-l', 'needle_9247', 'docs', 'lib'], { cwd: join(dir, 'Beta') });
      assert.equal(external.exitCode, 0, external.stderr.toString());
      assert.deepEqual(external.stdout.toString().trim().replaceAll('\\', '/').split(/\r?\n/).sort(),
        ['docs/unindexed.txt', 'lib/deeper/third.txt', 'lib/unit-23.txt']);
      await command(`evict-rg-${n}`, 'trim');
    }
    await native(dir, cli, command);
    const control = await searchTree('project');
    assert.equal(control.filesSearched, count); assert.equal(control.matches.length, 3);
    for (const id of members) {
      const results = await searchTree(id);
      assert.equal(results.filesSearched, count);
      assert.deepEqual(results.matches.map(m => m.path).sort(), control.matches.map(m => m.path).sort());
      report('native-search', { id, searched: results.filesSearched, hits: results.matches.length });
    }
    await command('evict-before-build', 'trim');
    // Run the installed compiler from outside the view; require both distinct
    // declaration outputs and a successful independent Node assertion per view.
    const tsc = fileURLToPath(import.meta.resolve('typescript/bin/tsc'));
    await Promise.all(members.map(async id => {
      const proc = Bun.spawn(['node', tsc, '--skipLibCheck', '--declaration', '--outDir', 'out', '--pretty', 'false'],
        { cwd: join(dir, id), stdout: 'pipe', stderr: 'pipe', timeout: 15000 });
      const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      assert.equal(code, 0, out + err);
      assert(text(join(dir, id, 'out/check.d.ts')).includes(mark(id)));
      await node(id, `require('node:assert/strict').equal(require('./out/check.js').inferred, '${mark(id)}')`);
      cleanup(join(dir, id, 'out'));
    }));
    report('build-and-test', members);
    // Exercise unmodified external writers. No JS preload or extension in these processes.
    await Promise.all(members.map((id, i) => node(id, `const fs=require('fs');
      const fd=fs.openSync('patch.bin','r+'); fs.writeSync(fd,Buffer.from([${31 + i}]),0,1,7313); fs.closeSync(fd);
      fs.renameSync('move.txt','moved.txt'); fs.unlinkSync('delete.txt'); fs.writeFileSync('new.txt','${id}');
      fs.writeFileSync('replace.tmp','${id}'); fs.renameSync('replace.tmp','replace.txt');`)));
    await command('evict-before-scan', 'trim');
    await command('cold-edits');
    const participants = members.map((id, i) => {
      const patch = Buffer.from(files['patch.bin']); patch[7313] = 31 + i;
      const expected: Record<string, Buffer | string> = { ...files, 'patch.bin': patch, 'shared.txt': seed.replace('left=base', mark(id)),
        'value.ts': `export const value = "${mark(id)}" as const;\n`, 'moved.txt': 'cold-move', 'new.txt': id, 'replace.txt': id };
      delete expected['move.txt']; delete expected['delete.txt'];
      return { id, expected };
    });
    async function scan() {
      const program = `const fs=require('fs'), hash=b=>require('crypto').createHash('sha256').update(b).digest('hex');
        const data={}; for(const f of fs.readdirSync('.',{recursive:true}))if(fs.statSync(f).isFile())data[f.replaceAll('\\\\','/')]=hash(fs.readFileSync(f));
        console.log(JSON.stringify(data))`;
      await Promise.all(participants.map(async ({ id, expected }) => {
        const actual = JSON.parse(await node(id, program));
        const wanted = Object.fromEntries(Object.entries(expected).map(([f, b]) => [f, new Bun.CryptoHasher('sha256').update(b).digest('hex')]));
        assert.deepEqual(actual, wanted, `missing, stale or corrupted bytes: ${id}`);
      }));
    }
    await scan();
    const full = await command('after-full-scan');
    await command('evict-after-scan', 'trim');
    const trimmed = await command('after-eviction');
    await scan();
    const replay = await command('after-second-full-scan');
    assert.deepEqual(entries(base), names);
    for (const [f, bytes] of Object.entries(files)) assert(readFileSync(join(base, f)).equals(Buffer.from(bytes)), f);
    for (const [i, state] of trimmed.entries()) {
      assert.equal(replay[i].errors, 0); assert(state.onDisk < 1024 * 1024, 'clean cache was not reclaimed');
      assert(replay[i].served > state.served, 'a subsequent scan must fetch evicted bytes');
    }
    report('verdict', { fullNamespace: true, independentWrites: true, baseUnchanged: true, nativeTools: true, rcopy: false,
      fullScanCachedMostBytes: full.some(s => s.onDisk >= 2 * 1024 * 1024), reclaimable: true });
  } finally {
    if (connected && provider.exitCode === null) { provider.stdin.write('stop\n'); provider.stdin.end(); }
    const stopped = await output.next();
    const code = await provider.exited;
    if (connected) { report('shutdown', stopped.value); assert.equal(code, 0); assert(stopped.value?.unregistered); }
  }
}

if (import.meta.main) {
  assert(process.platform === 'win32' && process.arch === 'x64');
  const evidence = mkdtempSync(join(tmpdir(), 'conductor-l3-'));
  const dir = join(evidence, 'scratch'); mkdirSync(dir);
  console.log('Evidence:', evidence);
  try { await test(dir, evidence); }
  finally {
    for (const f of ['native.jsonl', 'routing.jsonl']) if (existsSync(join(dir, f))) copyFileSync(join(dir, f), join(evidence, f));
    cleanup(dir);
  }
}
