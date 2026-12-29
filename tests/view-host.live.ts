// bun tests/view-host.live.ts [logical|sparse]. Real OMP RPC and task agents;
// only their chat-completion inputs are scripted. No repository or user profile writes.
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { cleanup, environment, launchArgs, response, type Step } from './view-driver.ts';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Database } from 'bun:sqlite';
import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';

const members = ['Alpha', 'Beta'];
const text = (path: string) => readFileSync(path, 'utf8');
const trace = (dir: string, data: object) => appendFileSync(join(dir, 'trace.jsonl'), JSON.stringify(data) + '\n');
const seed = 'left=base\nkeep1\nkeep2\nkeep3\nkeep4\nright=base\n';
const marker = (id: string) => `view_${id}_7391`;
const wanted = (id: string) => id === 'Alpha' ? 'left=base' : 'right=base';
const first = (id: string) => seed.replace(wanted(id), marker(id));

export default function probe(pi: ExtensionAPI) {
  const dir = process.env.VIEW_PROBE_DIR!;
  pi.on('before_provider_request', (e, ctx) => ({ ...e.payload as object, user: `view:${ctx.agent.id}` }));
  pi.on('session_start', (_, ctx) => trace(dir, { event: 'start', member: ctx.agent.id, cwd: ctx.cwd, sid: ctx.sessionManager.getSessionId() }));
  pi.registerFileWriteFallback(async req => { trace(dir, { event: 'fallback', path: req.dst }); return false; });
  pi.on('tool_call', (e, ctx) => {
    if (e.toolName !== 'read' || !ctx.agent.depth) return;
    if (e.input.path === 'alias.txt') return { input: { ...e.input, path: 'actual.txt' } };
    if (process.env.VIEW_PROBE_MODE !== 'sparse' || !['cold.txt', 'shared.txt', 'unindexed.txt'].includes(String(e.input.path))) return;
    const file = String(e.input.path);
    const dst = join(ctx.cwd, file);
    if (!existsSync(dst)) {
      assert(members.some(id => join(dir, id) === ctx.cwd));
      copyFileSync(join(dir, 'project', file), dst);
      trace(dir, { event: 'materialized', member: ctx.agent.id, file });
    }
  });
  pi.on('tool_result', (e, ctx) => trace(dir, { event: 'result', member: ctx.agent.id, cwd: ctx.cwd,
    tool: e.toolName, call: e.toolCallId, error: e.isError, input: e.input,
    output: e.content.filter(b => b.type === 'text').map(b => b.text).join('\n').slice(0, 1600) }));
}

const step = (name: string, args: object): Step => ({ name, args });
const read = (path: string) => step('read', { path });
const shell = (expr: string) => step('bash', { command: `node -p "${expr}"`, timeout: 10, pty: false });
const hover = step('lsp', { action: 'hover', file: 'check.ts', line: 2, symbol: 'inferred' });
const search = step('grep', { pattern: 'unindexed_token_447', path: '.' });
function actions(id: string, sparse: boolean) {
  return [read('alias.txt'), read('shared.txt'),
    step('edit', { path: 'shared.txt', old_string: wanted(id), new_string: marker(id) }),
    step('write', { path: 'private.txt', content: marker(id) + '\n' }),
    read('shared.txt'), read('private.txt'),
    shell(`require('fs').readFileSync('shared.txt','utf8')`),
    shell(`require('fs').existsSync('cold.txt')`), read('cold.txt'), shell(`require('fs').readFileSync('cold.txt','utf8')`),
    step('grep', { pattern: 'view_.*7391', path: 'shared.txt' }), hover,
    ...(sparse ? [read('peer.txt'), read('shared.txt'), shell(`require('fs').readFileSync('shared.txt','utf8')`),
      step('edit', { path: 'shared.txt', old_string: 'keep2', new_string: `continued_${id}` }), read('shared.txt'),
      shell(`require('fs').writeFileSync('shell.txt','${marker(id)}')`), read('shell.txt'),
      shell(`require('fs').readFileSync(require('path').resolve('../project/shared.txt'),'utf8')`),
      search, read('unindexed.txt'), search] : []),
  ];
}

// Barrier: both experts have finished mutating, neither has been released.
// Test publication separately from materialization and keep both conflict inputs.
function publish(dir: string) {
  const db = new Database(join(dir, 'views.sqlite'));
  try {
    db.exec('CREATE TABLE drafts(member TEXT,path TEXT,body TEXT,PRIMARY KEY(member,path)); CREATE TABLE head(path TEXT PRIMARY KEY,body TEXT)');
    const draft = (id: string, file: string) => db.query<{body:string}, [string,string]>('SELECT body FROM drafts WHERE member=? AND path=?').get(id, file)!.body;
    for (const id of members) for (const file of ['shared.txt', 'private.txt']) {
      db.run('INSERT INTO drafts VALUES (?,?,?)', [id, file, text(join(dir, id, file))]);
    }
    for (const file of ['shared.txt', 'private.txt']) {
      const merged = spawnSync('git', ['merge-file', '-p', ...['Alpha', 'project', 'Beta'].map(base => join(dir, base, file))], { cwd: dir, encoding: 'utf8' });
      assert.equal(merged.status, file === 'shared.txt' ? 0 : 1, merged.stderr);
      if (merged.status === 0) db.run('INSERT INTO head VALUES (?,?)', [file, merged.stdout]);
    }
    const accepted = db.query<{body:string}, []>("SELECT body FROM head WHERE path='shared.txt'").get()!.body;
    assert.equal(accepted, first('Alpha').replace(wanted('Beta'), marker('Beta')));
    assert.equal(db.query("SELECT * FROM head WHERE path='private.txt'").get(), null);
    for (const id of members) {
      assert.equal(draft(id, 'private.txt'), marker(id) + '\n');
      assert.equal(draft(id, 'shared.txt'), first(id));
      // Refresh the actual work path, not a separate result file. Both sessions
      // are waiting at the provider barrier, with no in-flight commands.
      writeFileSync(join(dir, id, 'shared.txt'), accepted);
      writeFileSync(join(dir, id, 'peer.txt'), draft(members.find(m => m !== id)!, 'private.txt'));
    }
    trace(dir, { event: 'published', accepted, conflict: 'private.txt', retained: members });
  } finally { db.close(); }
}


async function run(root: string, mode: string, lsp: string) {
  assert(['logical', 'sparse'].includes(mode));
  const sparse = mode === 'sparse';
  const dir = join(root, mode), cwd = join(dir, 'project'), profile = join(dir, 'profile');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(profile);
  const base = { 'shared.txt': seed, 'private.txt': 'original\n', 'cold.txt': 'cold_dependency\n', 'actual.txt': 'extension_destination\n',
    'alias.txt': 'extension_source\n', 'check.ts': 'import { value } from "./value";\nconst inferred = value;\n', 'tsconfig.json': '{}',
    'value.ts': 'export const value = "base_type" as const;\n', 'unindexed.txt': 'unindexed_token_447\n' };
  for (const [file, content] of Object.entries(base)) writeFileSync(join(cwd, file), content);
  writeFileSync(join(cwd, 'unused.bin'), new Uint8Array(1024 * 1024));
  for (const id of members) {
    mkdirSync(join(dir, id));
    for (const file of sparse ? ['actual.txt', 'check.ts', 'tsconfig.json', 'private.txt'] : ['shared.txt', 'private.txt']) {
      copyFileSync(join(cwd, file), join(dir, id, file));
    }
    writeFileSync(join(dir, id, 'value.ts'), `export const value = "${marker(id)}" as const;\n`);
  }
  writeFileSync(join(profile, 'lsp.json'), JSON.stringify({ servers: { 'typescript-language-server': {
    command: Bun.which('node'), args: [lsp, '--stdio'], fileTypes: ['.ts'], rootMarkers: ['tsconfig.json'],
    initOptions: { disableAutomaticTypingAcquisition: true, tsserver: { path: fileURLToPath(import.meta.resolve('typescript/lib/tsserver.js')) } } } } }));
  writeFileSync(join(profile, 'config.yml'), JSON.stringify({ modelRoles: { default: 'tprobe/driver', task: 'tprobe/driver', smol: 'tprobe/driver' },
    tools: { intentTracing: false }, edit: { mode: 'replace' }, lsp: { shared: false, diagnosticsOnWrite: false, diagnosticsOnEdit: false, formatOnWrite: false },
    task: { isolation: { enabled: false }, maxRecursionDepth: 2, workerThreads: 0, enableLsp: true, prewalk: false, completionProbe: false, pendingJobs: 'block' } }));
  const counts = new Map<string, number>();
  const barriers = new Map<number, PromiseWithResolvers<void>>();
  let failure: unknown;
  let done = false;
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 40, async fetch(req) {
    if (req.method !== 'POST' || !req.url.endsWith('/chat/completions')) return new Response(null, { status: 404 });
    const { user } = await req.json() as { user?: string };
    if (!user?.startsWith('view:')) return response('aux');
    const id = user.slice(5).split('.').at(-1)!;
    const n = counts.get(id) ?? 0;
    counts.set(id, n + 1);
    const call = `${id}_${n}`;
    try {
      if (id === 'Main') {
        if (!n) return response(call, step('task', { context: 'Disposable view test', tasks: members.map(name => ({ name, agent: 'task', task: `Probe ${name}`, solutionSpace: 'Execute provided sequence' })) }));
        if (!failure && members.some(m => (counts.get(m) ?? 0) <= actions(m, sparse).length) && n < 15) return response(call, step('wait', {}));
        done = true;
        return response(call);
      }
      assert(members.includes(id), id);
      if ([2, 4, 12].includes(n)) {
        const other = barriers.get(n);
        if (other) {
          try { if (sparse && n === 12) publish(dir); } finally { other.resolve(); }
        } else {
          const barrier = Promise.withResolvers<void>();
          barriers.set(n, barrier);
          const deadline = setTimeout(() => barrier.reject(Error(`barrier ${n}`)), 18000);
          try { await barrier.promise; } finally { clearTimeout(deadline); }
        }
      }
      return response(call, actions(id, sparse)[n]);
    } catch (error) { failure ??= error; return response(call); }
  }});
  writeFileSync(join(profile, 'models.yml'), JSON.stringify({ providers: { tprobe: { baseUrl: `${server.url}v1`, api: 'openai-completions', auth: 'none',
    models: [{ id: 'driver', name: 'View probe', contextWindow: 128000, maxTokens: 4096, supportsTools: true }] } } }));
  const repo = resolve(import.meta.dir, '..');
  const started = performance.now();
  const proc = Bun.spawn([...launchArgs(dir, import.meta.path), '--no-session'],
    { cwd: repo, env: environment(dir, mode), stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
  const errors = new Response(proc.stderr).text();
  const timer = setTimeout(() => proc.kill(), 45000);
  try {
    let buffer = '';
    for await (const chunk of proc.stdout.pipeThrough(new TextDecoderStream())) {
      const lines = (buffer + chunk).split('\n');
      buffer = lines.pop()!;
      for (const line of lines) {
        if (!line.startsWith('{')) continue;
        const frame = JSON.parse(line);
        if (frame.type === 'ready') {
          trace(dir, { event: 'rpc-ready', elapsedMs: Math.round(performance.now() - started) });
          proc.stdin.write(JSON.stringify({ id: 'start', type: 'prompt', message: 'View experiment' }) + '\n');
        }
        if (frame.type === 'extension_ui_request') proc.stdin.write(JSON.stringify({ id: frame.id, type: 'extension_ui_response', cancelled: true }) + '\n');
        if (frame.type === 'prompt_result' && (done || failure || frame.status === 'error')) proc.stdin.end();
      }
    }
    const code = await proc.exited;
    const stderr = await errors;
    if (stderr) writeFileSync(join(dir, 'stderr.txt'), stderr);
    assert.equal(code, 0, stderr.slice(-1200));
    if (failure) throw failure;
  } finally { clearTimeout(timer); server.stop(true); if (proc.exitCode === null) proc.kill(); }

  const rows = text(join(dir, 'trace.jsonl')).trim().split('\n').map(line => JSON.parse(line));
  const routes = text(join(dir, 'routing.jsonl')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(rows.filter(r => r.event === 'fallback').length, 0);
  const result = (id: string, n: number) => rows.find(row => row.call === `${id}_${n}`);
  for (const id of members) {
    const steps = actions(id, sparse);
    const outputs = steps.map((s, i) => [s.name, result(id, i)?.output?.slice(0, 125)]);
    console.log(mode, id, JSON.stringify(outputs));
    assert(routes.some(r => r.id === id && r.cwd));
    assert.equal(result(id, 0).cwd, sparse ? join(dir, id) : cwd);
    assert.match(result(id, 0).output, /extension_destination/);
    assert.equal(existsSync(join(dir, id, 'unused.bin')), false);
    if (!sparse) {
      assert(routes.some(r => r.id === id && r.fn === 'file'));
      assert.equal(text(join(dir, id, 'shared.txt')), first(id));
      for (const index of [4, 6]) assert.match(result(id, index).output, /left=base[\s\S]*right=base/);
      assert.match(result(id, 10).output, /No matches/);
      assert.match(result(id, 11).output, /base_type/);
      continue;
    }
    for (const [index, action] of steps.entries()) {
      const row = result(id, index);
      assert(row && !row.error && row.tool === action.name, JSON.stringify(row));
    }
    const peer = marker(members.find(m => m !== id)!);
    for (const index of [4, 5, 6, 10, 11]) {
      assert(result(id, index).output.includes(marker(id)), `${id}:${index}`);
      assert(!result(id, index).output.includes(peer));
    }
    assert.match(result(id, 7).output, /false/);
    for (const index of [8, 9]) assert.match(result(id, index).output, /cold_dependency/);
    assert(result(id, 12).output.includes(peer));
    for (const index of [13, 14, 16]) assert(members.every(m => result(id, index).output.includes(marker(m))));
    assert(result(id, 16).output.includes(`continued_${id}`));
    assert.equal(result(id, 18).output.trim(), marker(id));
    assert.equal(result(id, 19).output.trim(), seed.trim(), 'CWD routing is not a filesystem boundary');
    assert.match(result(id, 20).output, /No matches/);
    assert.match(result(id, 21).output, /unindexed_token_447/);
    assert.match(result(id, 22).output, /unindexed\.txt[\s\S]*unindexed_token_447/);
    assert.equal(text(join(dir, id, 'private.txt')), marker(id) + '\n');
  }
  const changed = Object.entries(base).filter(([file, value]) => text(join(cwd, file)) !== value).map(([file]) => file);
  console.log({ mode, changed, redirects: routes.filter(r => r.fn).length, fallbackCalls: 0, lazyCopies: rows.filter(r => r.event === 'materialized').length });
  if (sparse) {
    assert.deepEqual(changed, []);
    assert.equal(existsSync(join(cwd, 'shell.txt')), false);
    assert(rows.some(r => r.event === 'published'));
  } else {
    assert.deepEqual(changed, ['private.txt']);
    assert(members.some(id => text(join(cwd, 'private.txt')).trim() === marker(id)));
  }
}

if (import.meta.main) {
  const evidence = mkdtempSync(join(tmpdir(), 'conductor-view-'));
  const root = join(evidence, 'scratch');
  mkdirSync(root);
  console.log('Evidence:', evidence);
  const { installServer } = await import('./view-lsp.live.ts');
  try {
    const lsp = installServer(root);
    for (const mode of process.argv[2] ? [process.argv[2]] : ['logical', 'sparse']) {
      assert(['logical', 'sparse'].includes(mode));
      try { await run(root, mode, lsp); }
      finally {
        for (const file of ['routing.jsonl', 'trace.jsonl', 'stderr.txt', 'views.sqlite']) {
          const src = join(root, mode, file);
          if (existsSync(src)) copyFileSync(src, join(evidence, `${mode}-${file}`));
        }
      }
    }
  } finally { cleanup(root); }
}
