// bun tests/view-jobs.live.ts. A real OMP shell child holds a stale snapshot
// across publication. Test both native pending-job policies without timing races.
import { strict as assert } from 'node:assert';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';
import { cleanup, environment, launchArgs, response, type Step } from './view-driver.ts';

type Policy = 'handoff' | 'block';
type Job = { id: string; type: string; ownerId?: string; status: string; endTime?: number };
type Row = { member: string; event: string; tool?: string; output?: string; running: Job[]; recent: Job[]; call?: string };
const text = (f: string) => readFileSync(f, 'utf8');
const original = 'peer=0\nkeep1\nkeep2\nkeep3\nkeep4\nlocal=0\n';
const incoming = original.replace('peer=0', 'peer=1');
const dirty = original.replace('local=0', 'local=1');
const union = incoming.replace('local=0', 'local=1');

export default function watchJobs(pi: ExtensionAPI) {
  const log = join(process.env.VIEW_PROBE_DIR!, 'events.jsonl');
  pi.on('before_provider_request', (e, ctx) => {
    const jobs = ctx.getAsyncJobSnapshot();
    appendFileSync(log, JSON.stringify({ member: ctx.agent.id, event: 'turn', running: jobs?.running ?? [], recent: jobs?.recent ?? [] }) + '\n');
    return { ...e.payload as object, user: `view:${ctx.agent.id}` };
  });
  pi.on('tool_result', (e, ctx) => {
    const jobs = ctx.getAsyncJobSnapshot();
    appendFileSync(log, JSON.stringify({ member: ctx.agent.id, event: 'tool', tool: e.toolName, call: e.toolCallId,
      output: e.content.filter(b => b.type === 'text').map(b => b.text).join('\n').slice(0, 1500),
      running: jobs?.running ?? [], recent: jobs?.recent ?? [] }) + '\n');
  });
}

function settle(dir: string, pid: number) {
  // Do not trust an empty running list alone: confirm process exit and actual bytes.
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  const path = (name: string) => join(dir, 'Alpha', name);
  assert.equal(text(path('unsafe.txt')), dirty, 'blind hot refresh must demonstrate loss of the peer change');
  assert.equal(text(path('leased.txt')), dirty);
  assert.equal(text(path('conflict.txt')), 'local\n');
  const merged = (file: string) => spawnSync('git', ['merge-file', '-p', path(file), join(dir, 'project', file), join(dir, 'incoming', file)],
    { cwd: dir, encoding: 'utf8' });
  const ok = merged('leased.txt');
  assert.equal(ok.status, 0, ok.stderr); assert.equal(ok.stdout, union);
  writeFileSync(path('leased.next'), ok.stdout); renameSync(path('leased.next'), path('leased.txt'));
  assert.equal(merged('conflict.txt').status, 1);
  assert.equal(text(path('conflict.txt')), 'local\n');
  assert.equal(text(join(dir, 'incoming', 'conflict.txt')), 'peer\n');
  assert.equal(text(join(dir, 'project', 'leased.txt')), original);
  assert.equal(text(join(dir, 'project', 'unsafe.txt')), original);
  assert.equal(text(join(dir, 'project', 'conflict.txt')), 'base\n');
  assert.equal(text(path('leased.txt')), union);
}

async function run(dir: string, policy: Policy) {
  const profile = join(dir, 'profile'), view = join(dir, 'Alpha');
  for (const folder of [profile, view, join(dir, 'project'), join(dir, 'incoming')]) mkdirSync(folder, { recursive: true });
  for (const name of ['unsafe.txt', 'leased.txt', 'conflict.txt']) {
    for (const folder of [view, join(dir, 'project')]) writeFileSync(join(folder, name), name === 'conflict.txt' ? 'base\n' : original);
    writeFileSync(join(dir, 'incoming', name), name === 'conflict.txt' ? 'peer\n' : incoming);
  }
  writeFileSync(join(view, 'free.txt'), 'old\n');
  writeFileSync(join(profile, 'config.yml'), JSON.stringify({ modelRoles: { default: 'tprobe/driver', task: 'tprobe/driver', smol: 'tprobe/driver' },
    tools: { intentTracing: false }, edit: { mode: 'replace' }, task: { isolation: { enabled: false }, workerThreads: 0,
      enableLsp: false, prewalk: false, completionProbe: false, pendingJobs: policy } }));
  const log = join(dir, 'events.jsonl');
  const rows = (): Row[] => text(log).trim().split('\n').map(line => JSON.parse(line));
  const ready = Promise.withResolvers<number>(), release = Promise.withResolvers<void>();
  const token = crypto.randomUUID();
  let job = '', pid = 0, main = 0, child = 0, finished = false, released = false, failure: unknown;
  const read = (path: string): Step => ({ name: 'read', args: { path } });
  const wait: Step = { name: 'wait', args: {} };
  async function next(member: string, n: number, messages: string): Promise<Step | undefined> {
    assert(n < 14, `${member} did not settle`);
    const snapshot = rows().findLast(r => r.member === member && r.event === 'turn')!;
    if (member === 'Main' && !n) return { name: 'task', args: { context: 'Disposable writer probe', tasks: [
      { name: 'Alpha', agent: 'task', task: 'Probe background write', solutionSpace: 'Only execute the supplied local commands' }] } };
    if (member === 'Alpha') {
      if (!n) return { name: 'bash', args: { command: 'node writer.cjs &', timeout: 25, pty: false } };
      if (n === 1) {
        const timed = setTimeout(() => ready.reject(Error('writer did not snapshot files')), 8500);
        try { pid = await ready.promise; } finally { clearTimeout(timed); }
        const bash = rows().find(r => r.tool === 'bash')!;
        assert.match(bash.output!, /proc:\/\//);
        job = bash.running.find(j => j.type === 'bash')!.id;
        assert(snapshot.running.some(j => j.id === job));
        // Negative control: even atomic replacement loses the new version if
        // a previously started writer later publishes from its saved preimage.
        for (const [file, body] of [['unsafe.txt', incoming], ['free.txt', 'fresh_712\n']]) {
          writeFileSync(join(view, 'temp'), body); renameSync(join(view, 'temp'), join(view, file));
        }
        assert.equal(text(join(view, 'unsafe.txt')), incoming);
        assert.equal(text(join(view, 'leased.txt')), original);
        return read('free.txt');
      }
      if (n === 2) {
        assert(rows().some(r => r.tool === 'read' && r.output?.includes('fresh_712')));
        return; // Deliberately attempt to finish with the writer still alive.
      }
      if (policy === 'block' && !released) {
        assert.match(messages, /cannot finish while/i);
        assert(snapshot.running.some(j => j.id === job));
        released = true; release.resolve(); return wait;
      }
      if (snapshot.running.some(j => j.id === job)) return wait;
      return;
    }
    assert.equal(member, 'Main');
    if (policy === 'handoff' && job && !released && snapshot.running.some(j => j.id === job && j.ownerId === member)) {
      assert(!existsSync(join(view, 'done')));
      released = true; release.resolve(); return wait;
    }
    if (!released || snapshot.running.length || !existsSync(join(view, 'done'))) return wait;
    finished = true;
  }
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 30, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === `/${token}`) {
      ready.resolve(Number(req.headers.get('pid'))); await release.promise; return new Response('go');
    }
    if (!path.endsWith('/chat/completions')) return new Response(null, { status: 404 });
    const body = await req.json() as { user?: string; messages: unknown };
    if (!body.user?.startsWith('view:')) return response('aux');
    const member = body.user.slice(5), n = member === 'Main' ? main++ : child++;
    const call = `${member}_${n}`;
    if (failure) return response(call);
    try { return response(call, await next(member, n, JSON.stringify(body.messages))); }
    catch (err) { failure = err; release.resolve(); return response(call); }
  }});
  writeFileSync(join(view, 'writer.cjs'), `const fs=require('node:fs');
const stale=fs.readFileSync('unsafe.txt','utf8'), held=fs.readFileSync('leased.txt','utf8');
require('node:http').get('${server.url}${token}',{headers:{pid:String(process.pid)},timeout:20000},response=>{
  response.resume(); response.on('end',()=>{
    fs.writeFileSync('unsafe.txt',stale.replace('local=0','local=1'));
    fs.writeFileSync('leased.txt',held.replace('local=0','local=1'));
    fs.writeFileSync('conflict.txt','local\\n'); fs.writeFileSync('done','complete');
  });
}).on('timeout',()=>process.exit(9));`);
  writeFileSync(join(profile, 'models.yml'), JSON.stringify({ providers: { tprobe: { baseUrl: `${server.url}v1`, api: 'openai-completions', auth: 'none',
    models: [{ id: 'driver', name: 'View jobs', contextWindow: 128000, maxTokens: 4096, supportsTools: true }] } } }));
  const proc = Bun.spawn([...launchArgs(dir, import.meta.path), '--no-session'], { cwd: resolve(import.meta.dir, '..'),
    env: environment(dir, 'sparse'), stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
  const errors = new Response(proc.stderr).text();
  const timeout = setTimeout(() => { release.resolve(); proc.kill(); }, 35000);
  try {
    let buffer = '';
    for await (const chunk of proc.stdout.pipeThrough(new TextDecoderStream())) {
      const lines = (buffer + chunk).split('\n'); buffer = lines.pop()!;
      for (const line of lines) {
        if (!line.startsWith('{')) continue;
        const frame = JSON.parse(line);
        if (frame.type === 'ready') proc.stdin.write(JSON.stringify({ id: 'start', type: 'prompt', message: 'Background writer' }) + '\n');
        if (frame.type === 'extension_ui_request') proc.stdin.write(JSON.stringify({ id: frame.id, type: 'extension_ui_response', cancelled: true }) + '\n');
        if (frame.type === 'prompt_result' && (finished || failure || frame.status === 'error')) proc.stdin.end();
      }
    }
    const code = await proc.exited, stderr = await errors;
    if (failure) throw failure;
    assert.equal(code, 0, stderr.slice(-1200)); assert(finished && released && pid > 0);
    const owner = policy === 'block' ? 'Alpha' : 'Main';
    const end = rows().filter(r => r.member === owner).flatMap(r => r.recent).find(j => j.id === job && j.endTime && j.status === 'completed');
    assert(end, 'writer terminal receipt is required');
    settle(dir, pid);
    console.log({ policy, job, owner, stopped: true, blindRefreshLostPeer: true, independentRefreshVisible: true, merged: true, conflictPreserved: true });
  } finally { clearTimeout(timeout); release.resolve(); server.stop(true); if (proc.exitCode === null) proc.kill(); }
}

if (import.meta.main) {
  const evidence = mkdtempSync(join(tmpdir(), 'conductor-view-jobs-'));
  console.log('Evidence:', evidence);
  for (const policy of ['block', 'handoff'] as const) {
    const dir = join(evidence, policy);
    try { await run(dir, policy); }
    finally {
      const log = join(dir, 'events.jsonl');
      if (existsSync(log)) writeFileSync(join(evidence, `${policy}.jsonl`), text(log));
      cleanup(dir);
    }
  }
}
