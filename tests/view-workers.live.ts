// bun tests/view-workers.live.ts [0|1|2] — main only, unpropagated, or preloaded pool.
import { strict as assert } from 'node:assert';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { threadId } from 'node:worker_threads';
import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';
import { cleanup, environment, launchArgs, response, type Step } from './view-driver.ts';

const nested = 'ProbeZ';
const leaf = (id: string) => id.split('.').at(-1)!;
const seed = (id: string) => `seed:${id}\n`;
const body = (id: string) => `written:${id}\n`;
const text = (path: string) => readFileSync(path, 'utf8');
const optionalText = (path: string) => existsSync(path) ? text(path) : null;
const json = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
const record = (dir: string, file: string, row: object) => appendFileSync(join(dir, file), JSON.stringify(row) + '\n');
const rows = <T>(path: string): T[] => (optionalText(path) ?? '').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
const dispatch = (names: string[]): Step => ({ name: 'task', args: { context: 'Disposable worker CWD probe',
  tasks: names.map(name => ({ name, agent: 'worker-probe', task: `Probe ${name}`, solutionSpace: 'Execute scripted tools' })) } });
const read = (path: string): Step => ({ name: 'read', args: { path } });

interface AgentTrace {
  event: 'start' | 'result';
  id: string;
  cwd: string;
  pid: number;
  thread: number;
  main: boolean;
  call?: string;
  tool?: string;
  error?: boolean;
  output?: string;
}
interface Route { id: string; cwd: string; original: string }

export default function probe(pi: ExtensionAPI) {
  const dir = process.env.VIEW_PROBE_DIR!;
  const stamp = () => ({ thread: threadId, main: Bun.isMainThread, pid: process.pid });
  pi.on('before_provider_request', (e, ctx) => ({ ...e.payload as object,
    user: `view-worker:${ctx.agent.id}:${threadId}:${Number(Bun.isMainThread)}` }));
  pi.on('session_start', (_, ctx) => record(dir, 'trace.jsonl', { event: 'start', id: ctx.agent.id, cwd: ctx.cwd, ...stamp() }));
  pi.on('tool_result', (e, ctx) => record(dir, 'trace.jsonl', { event: 'result', id: ctx.agent.id, cwd: ctx.cwd, ...stamp(),
    call: e.toolCallId, tool: e.toolName, error: e.isError,
    output: e.content.filter(b => b.type === 'text').map(b => b.text).join('\n').slice(0, 2000) }));
}

async function run(dir: string, workerThreads: 0 | 1 | 2) {
  const members = Array.from(workerThreads === 2 ? 'ABCDEFGHIJKLMNOPQRS' : 'ABCDEFGHIJ', suffix => `Probe${suffix}`);
  const profile = join(dir, 'profile');
  const project = join(dir, 'project');
  mkdirSync(join(profile, 'agents'), { recursive: true });
  for (const id of ['project', ...members, nested]) {
    mkdirSync(join(dir, id));
    writeFileSync(join(dir, id, 'seed.txt'), seed(id));
  }
  // A profile-local blocking agent still runs via the native Task tool and
  // placement pool; blocking keeps native child outcomes in the task result.
  writeFileSync(join(profile, 'agents', 'worker-probe.md'), `---
name: worker-probe
description: Disposable worker probe
model: "@task"
spawns: "*"
blocking: true
---
Execute the requested probe.
`);
  json(join(profile, 'config.yml'), { modelRoles: { default: 'tprobe/driver', task: 'tprobe/driver', smol: 'tprobe/driver' },
    tools: { intentTracing: false }, task: { isolation: { enabled: false }, maxConcurrency: members.length,
      maxRecursionDepth: 3, workerThreads, enableLsp: false, prewalk: false, completionProbe: false, pendingJobs: 'block' } });

  const first = new Map<string, { thread: number; main: boolean }>();
  const counts = new Map<string, number>();
  const gate = Promise.withResolvers<void>();
  let nestedParent: string | undefined;
  let barrierTimer: ReturnType<typeof setTimeout> | undefined;
  let failure: unknown;
  let rpcDone = false;
  function fail(error: unknown) {
    failure ??= error;
    gate.resolve();
  }
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 40, async fetch(req) {
    if (req.method !== 'POST' || !req.url.endsWith('/chat/completions')) return new Response(null, { status: 404 });
    const { user } = await req.json() as { user?: string };
    const identity = /^view-worker:([^:]+):(\d+):([01])$/.exec(user ?? '');
    if (!identity) {
      record(dir, 'provider.jsonl', { event: 'unattributed', user });
      return response('aux');
    }
    const [, full, tid, main] = identity;
    const id = leaf(full);
    const n = counts.get(id) ?? 0;
    counts.set(id, n + 1);
    const call = `${id}_${n}`;
    record(dir, 'provider.jsonl', { event: 'request', id: full, n, thread: Number(tid), main: main === '1' });
    try {
      if (id === 'Main') return response(call, n === 0 ? dispatch(members) : undefined);
      assert(id === nested || members.includes(id), `Unexpected provider identity ${full}`);
      if (n === 0 && id !== nested) {
        first.set(id, { thread: Number(tid), main: main === '1' });
        // Every top-level task is now in flight before any can perform its
        // first read, exceeding the native pool threshold without a timing guess.
        barrierTimer ??= setTimeout(() => fail(Error(`Concurrent first requests: ${[...first.keys()].join(', ')}`)), 18000);
        if (first.size === members.length) {
          clearTimeout(barrierTimer);
          nestedParent = members.reduce((selected, m) => first.get(m)!.thread > first.get(selected)!.thread ? m : selected);
          record(dir, 'provider.jsonl', { event: 'barrier', arrivals: Object.fromEntries(first), nestedParent });
          gate.resolve();
        }
        await gate.promise;
      }
      if (failure) return response(call);
      const output = id === nested ? 'nested.txt' : 'output.txt';
      const step = n === 0 ? read('seed.txt') : n === 1 ? { name: 'write', args: { path: output, content: body(id) } }
        : n === 2 ? read(output) : n === 3 && id === nestedParent ? dispatch([nested]) : undefined;
      return response(call, step);
    } catch (error) { fail(error); return response(call); }
  }});
  json(join(profile, 'models.yml'), { providers: { tprobe: { baseUrl: `${server.url}v1`, api: 'openai-completions', auth: 'none',
    models: [{ id: 'driver', name: 'Worker probe', contextWindow: 128000, maxTokens: 4096, supportsTools: true }] } } });

  const proc = Bun.spawn([...launchArgs(dir, import.meta.path), '--no-session'], { cwd: resolve(import.meta.dir, '..'),
    env: { ...environment(dir, 'sparse'), VIEW_PROBE_WORKERS: workerThreads === 2 ? '1' : '0' },
    stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
  const stderr = new Response(proc.stderr).text();
  const timer = setTimeout(() => { fail(Error('RPC deadline expired')); proc.kill(); }, 38000);
  try {
    let buffer = '';
    const send = (message: object) => proc.stdin.write(JSON.stringify(message) + '\n');
    for await (const chunk of proc.stdout.pipeThrough(new TextDecoderStream())) {
      const lines = (buffer + chunk).split('\n');
      buffer = lines.pop()!;
      for (const line of lines) {
        if (!line.startsWith('{')) continue;
        const frame = JSON.parse(line);
        if (frame.type === 'ready') send({ id: 'start', type: 'prompt', message: 'Measure native task worker dispatch' });
        if (frame.type === 'extension_ui_request') send({ id: frame.id, type: 'extension_ui_response', cancelled: true });
        if (['ready', 'prompt_result', 'session_settled'].includes(frame.type)) record(dir, 'rpc.jsonl', frame);
        if (frame.type === 'prompt_result' && frame.id === 'start') {
          rpcDone = frame.status === 'completed' && frame.agentInvoked;
          if (!rpcDone) fail(Error(`RPC prompt result: ${JSON.stringify(frame)}`));
          if (frame.sessionSettled || failure) proc.stdin.end();
        }
        if (frame.type === 'session_settled' && rpcDone) proc.stdin.end();
      }
    }
    await proc.exited;
  } finally {
    clearTimeout(timer);
    clearTimeout(barrierTimer);
    if (proc.exitCode === null) proc.kill();
    await proc.exited;
    server.stop(true);
    const errors = await stderr;
    if (errors) writeFileSync(join(dir, 'stderr.txt'), errors);
  }

  const traces = rows<AgentTrace>(join(dir, 'trace.jsonl'));
  const routes = rows<Route>(join(dir, 'routing.jsonl'));
  const start = (id: string) => traces.find(row => row.event === 'start' && leaf(row.id) === id);
  const result = (id: string, i: number) => traces.find(row => row.call === `${id}_${i}`);
  const files = Object.fromEntries(['project', ...members, nested].map(id => [id, {
    seed: optionalText(join(dir, id, 'seed.txt')), output: optionalText(join(dir, id, 'output.txt')),
    nested: optionalText(join(dir, id, 'nested.txt')),
  }]));
  const parent = nestedParent && start(nestedParent);
  const child = start(nested);
  const nestedRoute = routes.find(route => route.id === nested);
  const summary = { workerThreads, rpcDone, code: proc.exitCode, barrierCount: first.size,
    members: members.map(id => ({ id, thread: start(id)?.thread, main: start(id)?.main, cwd: start(id)?.cwd,
      read: result(id, 0)?.output?.trim(), write: result(id, 1)?.output?.trim(), readBack: result(id, 2)?.output?.trim() })),
    nested: { parent, child, route: nestedRoute, task: nestedParent && result(nestedParent, 3),
      read: result(nested, 0), write: result(nested, 1), readBack: result(nested, 2) }, files };
  json(join(dir, 'summary.json'), summary);
  console.log(JSON.stringify({ workerThreads, barrier: first.size,
    threads: Object.fromEntries(summary.members.map(member => [member.id, member.thread ?? null])),
    workerIO: summary.members.filter(member => member.main === false),
    nested: { parent: parent || null, child: child ?? null, routed: !!nestedRoute,
      seed: summary.nested.read?.output?.trim(), written: summary.nested.readBack?.output?.trim() },
    project: files.project }));

  if (failure) throw failure;
  assert.equal(proc.exitCode, 0);
  assert(rpcDone);
  assert.equal(first.size, members.length);
  const main = start('Main');
  assert(main?.main && main.thread === 0);
  assert.deepEqual(files.project, { seed: seed('project'), output: null, nested: null });
  function nativeIO(session: AgentTrace, source: string, dest: 'output' | 'nested') {
    const id = leaf(session.id);
    const readSeed = result(id, 0), write = result(id, 1), readBack = result(id, 2);
    for (const [row, tool] of [[readSeed, 'read'], [write, 'write'], [readBack, 'read']] as const) {
      assert(row && !row.error && row.tool === tool, JSON.stringify({ id, tool, row }));
      assert.equal(row.cwd, session.cwd);
      assert.equal(row.thread, session.thread);
      assert.equal(row.pid, main!.pid);
    }
    assert.equal(readSeed!.output!.trim(), seed(source).trim());
    assert.equal(readBack!.output!.trim(), body(id).trim());
    assert.equal(files[source][dest], body(id));
  }
  for (const id of members) {
    const session = start(id);
    const arrived = first.get(id)!;
    assert(session && session.cwd === join(dir, id), JSON.stringify(session));
    assert.deepEqual({ thread: session.thread, main: session.main }, arrived);
    assert.equal(session.main, session.thread === 0);
    assert(routes.some(route => route.id === id && route.original === project && route.cwd === session.cwd));
    nativeIO(session, id, 'output');
  }
  const workers = [...first.values()].filter(entry => !entry.main);
  if (workerThreads) {
    assert(workers.length > 0 && workers.length < members.length, 'No mixed native main/Worker placement');
    assert.equal(new Set(workers.map(entry => entry.thread)).size, workerThreads);
  } else {
    assert.equal(workers.length, 0, 'Baseline unexpectedly used a Worker');
  }
  assert(parent && child, `Missing nested task: ${JSON.stringify(summary.nested)}`);
  assert.equal(parent.main, !workerThreads);
  assert.equal(child.id, `${parent.id}.${nested}`);
  assert.equal(child.thread, parent.thread);
  assert.equal(child.pid, parent.pid);
  const nestedResult = result(leaf(parent.id), 3);
  assert(nestedResult?.tool === 'task' && !nestedResult.error, JSON.stringify(nestedResult));
  assert.equal(Boolean(nestedRoute), workerThreads !== 1, 'Unexpected nested route with this preload policy');
  if (nestedRoute) assert.deepEqual(nestedRoute, { id: nested, cwd: join(dir, nested), original: parent.cwd });
  const destination = nestedRoute ? nested : leaf(parent.id);
  assert.equal(child.cwd, join(dir, destination));
  nativeIO(child, destination, 'nested');
  assert.equal(files[nestedRoute ? leaf(parent.id) : nested].nested, null);
}

if (import.meta.main) {
  const mode = process.argv[2];
  assert(mode === undefined || mode === '0' || mode === '1' || mode === '2', 'Usage: bun tests/view-workers.live.ts [0|1|2]');
  const modes: (0 | 1 | 2)[] = mode === undefined ? [0, 1, 2] : [mode === '0' ? 0 : mode === '1' ? 1 : 2];
  const evidence = mkdtempSync(join(tmpdir(), 'conductor-workers-'));
  const scratch = join(evidence, 'scratch');
  mkdirSync(scratch);
  console.log('Evidence:', evidence);
  const failures: unknown[] = [];
  try {
    for (const threads of modes) {
      const dir = join(scratch, String(threads));
      try { await run(dir, threads); }
      catch (error) { failures.push(error); console.error(`workerThreads=${threads}:`, error); }
      finally {
        for (const file of ['provider.jsonl', 'routing.jsonl', 'trace.jsonl', 'rpc.jsonl', 'stderr.txt', 'summary.json']) {
          const path = join(dir, file);
          if (existsSync(path)) copyFileSync(path, join(evidence, `${threads}-${file}`));
        }
      }
    }
  } finally { cleanup(scratch); }
  if (failures.length) process.exitCode = 1;
}
