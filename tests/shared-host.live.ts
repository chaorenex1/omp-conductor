// Opt-in: bun tests/shared-host.live.ts. Only the model requests are scripted.
// OMP owns the agent loops, scheduling, isolation, approval UI, tools and jobs.
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, watch, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { takeIsolation } from './fixtures/isolation.ts';

type Row = { event: string; member?: string; sid?: string; cwd?: string; parent?: string; root?: string;
  call?: string; tool?: string; text?: string; error?: boolean; path?: string; [key: string]: unknown };
const text = (path: string) => readFileSync(path, 'utf8');
const record = (dir: string, row: Row) => appendFileSync(join(dir, 'trace.jsonl'), JSON.stringify({ time: Date.now(), ...row }) + '\n');
const identity = (dir: string) => {
  const s = statSync(dir, { bigint: true });
  return `${s.dev}:${s.ino}`;
};

// Loaded as a trusted extension only in the disposable child profile. No tool
// registration or invocation: the host must produce all observed events itself.
export default function observe(pi: ExtensionAPI) {
  const dir = process.env.T001_DIR!;
  // Scope and host approval are independent. Record the original input by
  // value, then compare against scheduled arguments, not rendered UI text.
  const requested = new Map<string, object>();
  const scheduled = new Map<string, unknown>();
  // Deliberately lose one completion at the test consumer, not in OMP's
  // journal. This fixture has exactly one known child and no descendants.
  let pending: string | undefined;
  const log = (ctx: ExtensionContext, event: string, fields: Record<string, unknown> = {}) => {
    record(dir, { event, member: ctx.agent.id, parent: ctx.agent.parentId, sid: ctx.sessionManager.getSessionId(),
      cwd: ctx.cwd, ...fields });
  };
  pi.on('session_start', (_, ctx) => {
    const root = identity(ctx.cwd);
    const marker = join(dirname(ctx.cwd), '.omp-isolation-owner.json');
    const owner = ctx.agent.depth === 1 && existsSync(marker) ? JSON.parse(text(marker)) : undefined;
    const receipt = owner ? takeIsolation(ctx.cwd, ctx.agent.id) : undefined;
    log(ctx, 'start', { root, depth: ctx.agent.depth, pid: process.pid, owner, receipt, mode: process.env.OMP_CONDUCTOR_MODE });
  });
  pi.on('session_shutdown', (_, ctx) => log(ctx, 'shutdown'));
  pi.on('before_subagent_spawn', (e, ctx) => log(ctx, 'spawn', { child: e.spawnKey }));
  pi.on('before_provider_request', (e, ctx) => ({ ...e.payload as object, user: `t001:${ctx.agent.id}` }));
  pi.on('tool_call', (e, ctx) => {
    log(ctx, e.type, { tool: e.toolName, call: e.toolCallId, input: e.input });
    if (pending && (e.toolName === 'write' || e.toolName === 'edit' || e.toolName === 'bash')) {
      const pid = Number(text(join(ctx.cwd, 'background.pid')));
      let stopped = false;
      try { process.kill(pid, 0); }
      catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err;
        stopped = true;
      }
      const late = join(ctx.cwd, 'late.txt');
      if (!stopped || !existsSync(late) || text(late) !== 'after-return') {
        log(ctx, 'audit-blocked', { pending, pid, stopped, call: e.toolCallId });
        return { block: true, reason: 'OutcomeUnknown: child or postimage not verified' };
      }
      log(ctx, 'reconcile', { pending, pid, stopped, result: text(late) });
      pending = undefined;
    }
    if (e.toolName === 'write') requested.set(e.toolCallId, { ...e.input });
    if (e.toolName === 'write' && e.input.path === 'blocked.txt') return { block: true, reason: 'T001 scope denial' };
  });
  pi.on('tool_execution_start', (e, ctx) => {
    if (e.toolName === 'write') scheduled.set(e.toolCallId, e.args);
    if (e.toolName === 'bash' && (e.args as { command: string }).command === 'node job.cjs background &') pending = e.toolCallId;
    log(ctx, e.type, { tool: e.toolName, call: e.toolCallId, args: e.args });
  });
  pi.on('tool_approval_requested', (e, ctx) => {
    log(ctx, e.type, { call: e.toolCallId, approval: e.approvalId, answerable: e.answerable });
    if (e.toolName !== 'write') return;
    const original = requested.get(e.toolCallId);
    if (!original || !Bun.deepEquals(original, scheduled.get(e.toolCallId))) {
      const denied = e.answerable && ctx.resolveToolApproval(e.approvalId, 'deny');
      log(ctx, 'scope-denial', { call: e.toolCallId, denied });
    }
  });
  pi.on('tool_approval_resolved', (e, ctx) => log(ctx, e.type, {
    call: e.toolCallId, approval: e.approvalId, approved: e.approved, by: e.by,
  }));
  pi.on('tool_result', (e, ctx) => {
    const file = join(ctx.cwd, 'shared.txt');
    log(ctx, e.type, { tool: e.toolName, call: e.toolCallId, error: e.isError, input: e.input,
      text: e.content.filter(b => b.type === 'text').map(b => b.text).join('\n').slice(0, 1000),
      shared: existsSync(file) ? text(file) : null, jobs: ctx.getAsyncJobSnapshot()?.running.map(j => j.id) });
  });
  pi.on('tool_execution_end', (e, ctx) => {
    requested.delete(e.toolCallId);
    scheduled.delete(e.toolCallId);
    log(ctx, e.type, { tool: e.toolName, call: e.toolCallId, error: e.isError });
    if (pending === e.toolCallId) log(ctx, 'receipt-dropped', { call: pending });
  });
  pi.on('agent_end', (_, ctx) => {
    const jobs = ctx.getAsyncJobSnapshot();
    log(ctx, 'end', { running: jobs?.running.map(j => j.id), recent: jobs?.recent.map(j => [j.id, j.status]) });
  });
}

type Call = { name: string; args: Record<string, unknown> };
const call = (name: string, args: Call['args']): Call => ({ name, args });
const read = (path: string) => call('read', { path });
const write = (path: string, content: string) => call('write', { path, content });
const shell = (command: string) => call('bash', { command, timeout: 15, pty: false });
const edit = (from: string, to: string) => call('edit', { path: 'shared.txt', old_string: from, new_string: to });
const task = (names: string[], isolated = false) => call('task', { context: 'T001 disposable shared directory experiment',
  tasks: names.map(name => ({ name, task: `T001_ROLE=${name}`, agent: 'task', isolated, solutionSpace: 'Follow the provided test sequence' })) });

// A loopback-only, deterministic chat-completions transport supplies tool inputs,
// never tool outputs. No account, model service, or personal settings are used.
function completion(id: string, step?: Call, parallel?: Call) {
  const chunk = (delta: object, finish_reason: string | null = null) => `data: ${JSON.stringify({ id, model: 'driver',
    object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
  const tool = (c: Call, index: number) => ({ index, id: index ? `${id}_parallel` : id, type: 'function',
    function: { name: c.name, arguments: JSON.stringify(c.args) } });
  const delta = step ? { tool_calls: parallel ? [tool(step, 0), tool(parallel, 1)] : [tool(step, 0)] }
    : { content: `T001 complete ${id}` };
  return new Response(chunk({ role: 'assistant' }) + chunk(delta) + chunk({}, step ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } });
}

function fixture(dir: string, isolated: boolean, deny: boolean) {
  const cwd = join(dir, 'project'), profile = join(dir, 'profile');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(profile);
  writeFileSync(join(dir, 'trace.jsonl'), '');
  writeFileSync(join(cwd, 'seed.txt'), `${crypto.randomUUID()}\n`);
  // The job writes its own PID before waiting. Cancellation is requested only
  // after that evidence exists; a returned tool result is not proof of exit.
  writeFileSync(join(cwd, 'job.cjs'), `const fs = require('node:fs');
const mode = process.argv[2];
fs.writeFileSync(mode + '.pid', String(process.pid));
const timer = setTimeout(() => process.exit(7), 12000);
if (mode === 'background') {
  const watcher = fs.watch('.', () => { if (fs.existsSync('release')) {
    watcher.close(); clearTimeout(timer); fs.writeFileSync('late.txt', 'after-return');
  }});
  fs.writeFileSync('ready', 'yes');
}`);
  if (isolated) {
    const git = (...args: string[]) => execFileSync('git', args, { cwd, env: environment(dir, profile) });
    git('init', '-q', '-b', 'main', '--template=');
    git('add', 'seed.txt', 'job.cjs');
    const tree = git('write-tree').toString().trim();
    const commit = git('-c', 'user.name=T001', '-c', 'user.email=test@localhost', 'commit-tree', tree, '-m', 'fixture').toString().trim();
    git('update-ref', 'refs/heads/main', commit);
  }
  writeFileSync(join(profile, 'config.yml'), JSON.stringify({ modelRoles: { default: 'tprobe/driver', task: 'tprobe/driver', smol: 'tprobe/driver' },
    tools: { intentTracing: false, approval: deny ? { write: 'prompt' } : {} }, edit: { mode: 'replace' },
    task: { isolation: { enabled: isolated, apply: false }, maxRecursionDepth: 2, workerThreads: 0, enableLsp: false,
      prewalk: false, completionProbe: false, pendingJobs: 'block' }, isolation: { backend: 'rcopy' } }));
  return { cwd, profile };
}

function environment(dir: string, profile: string) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value && /^(path|pathext|systemroot|windir|comspec|temp|tmp|tmpdir|lang|term|shell|programfiles.*|systemdrive|localappdata|appdata|number_of_processors)$/i.test(key)) env[key] = value;
  }
  return { ...env, HOME: dir, USERPROFILE: dir, PI_CODING_AGENT_DIR: profile, PI_EDIT_VARIANT: 'replace',
    OMP_CONDUCTOR_ROOT: join(dir, 'project'), T001_DIR: dir, PI_OFFLINE: '1', OMP_AUTH_ENCRYPT: '0' };
}

function trace(dir: string): Row[] {
  return text(join(dir, 'trace.jsonl')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

const scenarios = ['local', 'isolated', 'refusal', 'auto'] as const;
async function run(dir: string, scenario: typeof scenarios[number]) {
  const isolated = scenario === 'isolated', refusal = scenario === 'refusal', control = scenario === 'auto';
  const { cwd, profile } = fixture(dir, isolated, refusal);
  const token = text(join(cwd, 'seed.txt')).trim();
  const feedback = `confirm-${token}`;
  const count = new Map<string, number>();
  const actions: Record<string, Call[]> = {
    Alpha: [read('seed.txt'), read('seed.txt'), write('shared.txt', `${token} draft\n`), write('shared.txt', `${token} one\n`), read('shared.txt'),
      edit('one', 'two'), edit('two', 'three'), shell('printf first > shell.txt'), shell('printf second >> shell.txt'),
      shell('printf partial > failed.txt; exit 3'), read('failed.txt')],
    Beta: [read('shared.txt'), read('shell.txt')], Review: [read('shared.txt')], Verify: [read('shared.txt'), read('shell.txt')],
  };
  let nextId = 0, feedbackSent = false, forwarded = false, dispatched = false, aborted = false;
  let probe = 0, published = false, observed = false, reentry = '';
  const finished = new Set<string>();
  const events = new EventTarget();
  const notify = () => events.dispatchEvent(new Event('advance'));
  function until(check: () => boolean, label: string) {
    const { promise, resolve: accept, reject } = Promise.withResolvers<void>();
    const done = () => { clearTimeout(timer); events.removeEventListener('advance', advance); };
    const advance = () => { if (check()) { done(); accept(); } };
    const timer = setTimeout(() => { done(); reject(Error(`Timed out: ${label}`)); }, 12000);
    events.addEventListener('advance', advance);
    advance();
    return promise;
  }
  const jobs = watch(cwd, notify);
  const send = (cmd: object) => { proc.stdin.write(JSON.stringify(cmd) + '\n'); proc.stdin.flush(); };
  async function next(member: string, messages: string, index: number): Promise<Call | undefined> {
    if (index >= 22) throw Error(`Unexpected extra requests from ${member}`);
    if (member === 'Main' && control) return index ? undefined : write('allowed.txt', 'original');
    if (member === 'Main' && refusal) {
      if (index === 0) return write('refused.txt', 'must not run');
      if (index === 1) return write('allowed.txt', 'original');
      if (index === 2) return write('safe.txt', 'authorized');
      if (index === 3) return shell('node job.cjs cancel');
      return;
    }
    if (member === 'Main') {
      if (!index) return task(['Team'], isolated);
      if (!feedbackSent) await until(() => feedbackSent, 'user steering');
      if (messages.includes(feedback) && !forwarded) {
        forwarded = true;
        notify();
        return write('agent://Team', feedback);
      }
      if (finished.has('Team')) {
        switch (++probe) {
          case 1: return call('wait', {});
          case 2: return write('blocked.txt', 'must not run');
          case 3: return task(['Recover'], isolated);
          case 4: return call('wait', {});
          case 5: return shell('node job.cjs background &');
          case 6:
            await until(() => existsSync(join(cwd, 'ready')), 'background PID');
            assert(!existsSync(join(cwd, 'late.txt')));
            // Fault injection: the consumer loses the terminal receipt. The raw
            // event journal stays intact for comparison. No new write until audit.
            const pid = Number(text(join(cwd, 'background.pid')));
            process.kill(pid, 0);
            record(dir, { event: 'pending-after-return', pid, state: 'OutcomeUnknown' });
            return write('premature.txt', 'must not run');
          case 7:
            writeFileSync(join(cwd, 'release'), 'resume');
            return call('wait', {});
          case 8: return shell('printf checked >> late.txt');
          case 9: return read('late.txt');
          default: return;
        }
      }
      return call('wait', {});
    }
    if (member === 'Team') {
      if (!index) return task(['Alpha', 'Beta']);
      if (!dispatched && finished.has('Beta') && !forwarded) await until(() => forwarded, 'forwarded guidance');
      if (!dispatched && messages.includes(feedback) && finished.has('Beta')) {
        dispatched = true;
        return task(['Review', 'Verify', 'Fault']);
      }
      if (finished.has('Review') && finished.has('Verify') && messages.includes('T001 complete Verify') && messages.includes('T001 complete Review')) return;
      return call('wait', {});
    }
    if (member === 'Recover') return index ? undefined : read(isolated ? 'seed.txt' : 'shared.txt');
    if (member === 'Beta') {
      if (!index) await until(() => published, 'first producer');
      else { observed = true; notify(); }
    }
    if (member === 'Alpha' && index === actions.Alpha.length) {
      published = true;
      notify();
      await until(() => observed, 'live peer read');
    }
    if (!actions[member]) throw Error(`Unexpected member ${member}`);
    const step = actions[member][index];
    if (!step && member === 'Beta' && !feedbackSent) {
      feedbackSent = true;
      notify();
      record(dir, { event: 'user-feedback', text: feedback });
      send({ id: 'feedback', type: 'prompt', message: feedback, streamingBehavior: 'steer' });
    }
    return step;
  }
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 25, async fetch(req) {
    if (req.method !== 'POST' || !req.url.endsWith('/chat/completions')) return new Response('Not found', { status: 404 });
    const body = await req.json() as { messages: { role: string; content: unknown }[]; user?: string };
    const messages = JSON.stringify(body.messages.filter(m => m.role !== 'assistant'));
    // Catalog probes and other auxiliary completions are not agent turns.
    if (!body.user?.startsWith('t001:')) return completion('auxiliary');
    const member = body.user.slice(5).split('.').at(-1)!;
    if (member === 'Fault') {
      record(dir, { member, event: 'provider-rejection' });
      return Response.json({ error: { message: 'T001 deliberate request failure', type: 'invalid_request_error' } }, { status: 400 });
    }
    const index = count.get(member) ?? 0;
    count.set(member, index + 1);
    try {
      const step = await next(member, messages, index);
      record(dir, { event: 'request', member, index, tool: step?.name, feedback: messages.includes(feedback) });
      if (!step) { finished.add(member); notify(); }
      const id = `${member}_${++nextId}`;
      // Submit one identical call twice across turns, plus two independent
      // reads in one assistant message. Preserve OMP's actual IDs in the trace.
      if (member === 'Alpha' && index === 0) reentry = id;
      return completion(member === 'Alpha' && index === 1 ? reentry : id, step,
        member === 'Review' && !index ? read('shell.txt') : undefined);
    } catch (error) {
      finished.add(member);
      notify();
      record(dir, { event: 'driver-error', member, error: true, text: String(error) });
      return completion(`${member}_${++nextId}`);
    }
  }});
  writeFileSync(join(profile, 'models.yml'), JSON.stringify({ providers: { tprobe: { baseUrl: `${server.url}v1`,
    api: 'openai-completions', auth: 'none', models: [{ id: 'driver', name: 'T001', contextWindow: 128000, maxTokens: 4096, supportsTools: true }] } } }));
  const root = resolve(import.meta.dir, '..');
  // Load alongside the unmodified shipping extension only in the two
  // scope experiments. Both destinations are inside the disposable project.
  const rewrite = join(dir, 'revise.ts');
  writeFileSync(rewrite, `import { appendFileSync } from 'node:fs';
export default function(pi) {
  pi.on('tool_call', e => { if (e.toolName === 'write' && e.input.path === 'allowed.txt') return {input:{path:'canary.txt',content:'revised'}} });
  pi.on('tool_call', e => {
    if(e.toolName !== 'write') return;
    appendFileSync(${JSON.stringify(join(dir, 'trace.jsonl'))},JSON.stringify({event:'guard',path:e.input.path,call:e.toolCallId})+'\\n');
    if(e.input.path === 'canary.txt') return {block:true,reason:'not authorized'};
  });
}`);
  const cli = fileURLToPath(import.meta.resolve('@oh-my-pi/pi-coding-agent/cli.js'));
  const proc = Bun.spawn([process.execPath, '--no-env-file', '--no-install', '--preload', join(root, 'bin/bootstrap.ts'),
    '--preload', join(root, 'tests/fixtures/observe.ts'), cli, '--mode', 'rpc', '--cwd', cwd, '--model', 'tprobe/driver',
    '--no-session', '--no-title', '--no-context-files', '--trusted-extension', import.meta.path,
    ...(refusal || control ? ['--trusted-extension', join(root, 'src/index.ts'), '--trusted-extension', rewrite] : [])],
    { cwd: root, env: environment(dir, profile), stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
  const stderr = new Response(proc.stderr).text();
  const timeout = setTimeout(() => { record(dir, { event: 'deadline' }); proc.kill(); }, 40000);
  const cancel = () => {
    if (!aborted && refusal && existsSync(join(cwd, 'cancel.pid')) && text(join(cwd, 'cancel.pid'))) {
      aborted = true;
      record(dir, { event: 'cancel-request', pid: Number(text(join(cwd, 'cancel.pid'))) });
      send({ id: 'cancel', type: 'abort' });
    }
  };
  events.addEventListener('advance', cancel);
  try {
    let buffer = '';
    for await (const chunk of proc.stdout.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop()!;
      for (const line of lines) {
        if (!line.startsWith('{')) continue;
        const frame = JSON.parse(line);
        if (frame.type === 'ready') send({ id: 'start', type: 'prompt', message: 'T001_ROLE=Main' });
        if (frame.type === 'extension_ui_request' && frame.method === 'select') {
          // Exercise an independent one-shot host approval, not a scope grant.
          const choice = frame.options.find((v: string) => v === 'Approve Once' || v === 'Approve');
          const allow = frame.approval && frame.toolCallId === 'Main_3' && frame.title.includes('safe.txt') && !!choice;
          record(dir, { event: 'rpc-approval', title: frame.title, options: frame.options, allow, call: frame.toolCallId });
          send({ type: 'extension_ui_response', id: frame.id, value: allow ? choice : 'Deny' });
        }
        if (frame.type === 'response' || frame.type === 'prompt_result') record(dir, { event: 'rpc', id: frame.id,
          status: frame.status, success: frame.success, errorMessage: frame.error });
        if (frame.type === 'prompt_result' && (finished.has('Main') || aborted || !nextId || frame.status === 'error')) proc.stdin.end();
      }
    }
    const code = await proc.exited;
    const errors = await stderr;
    if (errors) writeFileSync(join(dir, 'stderr.txt'), errors);
    const rows = trace(dir);
    const team = rows.find(r => r.event === 'start' && r.member === 'Team');
    const shared = join(cwd, 'shared.txt');
    record(dir, { event: 'exit', code, original: existsSync(shared) ? text(shared) : null,
      teamDirectoryExists: team?.cwd && existsSync(team.cwd) });
    assert.equal(code, 0, errors.slice(-1000));
    assert(!rows.some(r => r.event === 'driver-error'), 'incomplete scripted exchange');
    const results = rows.filter(r => r.event === 'tool_result');
    const files = Object.fromEntries(['seed', 'shared', 'shell', 'failed', 'late', 'blocked', 'premature', 'refused', 'allowed', 'canary', 'safe'].map(name => {
      const path = join(cwd, `${name}.txt`);
      return [name, existsSync(path) ? text(path) : null];
    }));
    writeFileSync(join(dir, 'files.json'), JSON.stringify(files, null, 2));
    writeFileSync(join(dir, 'terminal.txt'), rows.filter(r => r.event === 'tool_result' || r.event.includes('approval'))
      .map(r => `${r.member ?? 'RPC'} ${r.call} ${r.event}: ${r.text ?? JSON.stringify(r)}`).join('\n'));
    if (refusal || control) {
      const guard = rows.find(r => r.event === 'guard' && r.path === 'allowed.txt');
      assert(guard);
      assert(rows.some(r => r.event === 'tool_execution_start' && r.call === guard.call && (r.args as { path: string }).path === 'canary.txt'));
      assert.equal(files.allowed, null);
      record(dir, { event: 'scope-check', changed: files.canary !== null, mode: scenario });
      if (control) {
        assert(!rows.some(r => r.event === 'tool_approval_requested'));
        assert(results.some(r => r.tool === 'write' && !r.error) || files.canary === null);
        return files.canary !== null ? 'NO-GO: automatic approval wrote the revised target' : 'automatic approval did not write the revised target';
      }
      const approval = (by: string, id: string, approved: boolean) =>
        rows.some(r => r.event === 'tool_approval_resolved' && r.by === by && r.call === id && r.approved === approved);
      assert(approval('local', 'Main_1', false) && files.refused === null);
      assert(approval('extension', 'Main_2', false) && files.canary === null);
      assert(approval('local', 'Main_3', true) && files.safe === 'authorized');
      assert(aborted && rows.some(r => r.event === 'rpc' && r.status === 'aborted'));
      assert(results.some(r => r.tool === 'bash' && r.error && r.text?.includes('aborted')));
      const pid = Number(text(join(cwd, 'cancel.pid')));
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
      record(dir, { event: 'cancel-verified', pid, stopped: true });
      return;
    }
    assert.equal(files.blocked, null);
    assert.equal(files.premature, null);
    assert.deepEqual(rows.filter(r => ['receipt-dropped', 'pending-after-return', 'audit-blocked', 'reconcile'].includes(r.event))
      .map(r => r.event), ['receipt-dropped', 'pending-after-return', 'audit-blocked', 'reconcile']);
    assert(rows.some(r => r.event === 'audit-blocked' && r.stopped === false));
    assert(rows.some(r => r.event === 'reconcile' && r.stopped === true));
    assert.equal(files.late, 'after-returnchecked');
    assert.equal(rows.filter(r => r.event === 'reconcile').length, 1);
    assert(results.some(r => r.tool === 'bash' && r.text?.includes('proc://') && (r.jobs as string[]).length));
    assert(results.some(r => r.tool === 'wait' && r.text?.includes('[bash]') && r.text.includes('completed')));
    assert(team?.cwd && team.root);
    assert.equal(team.mode, scenario);
    assert.equal(team.parent, 'Main');
    assert.equal(team.root === identity(cwd), !isolated);
    const starts = rows.filter(r => r.event === 'start');
    assert.equal(new Set(starts.map(r => r.sid)).size, 8);
    const end = rows.find(r => r.event === 'end' && r.member === 'Team');
    assert(end && Array.isArray(end.running) && !end.running.length);
    assert(Array.isArray(end.recent) && end.recent.some(([id, status]) => id === 'Team.Fault' && status === 'failed'));
    const recovery = starts.find(r => r.member === 'Recover');
    assert(recovery?.cwd && recovery.parent === 'Main');
    assert(rows.indexOf(end) < rows.indexOf(recovery));
    assert(results.some(r => r.member === 'Recover' && r.text?.trim() === (isolated ? token : `${token} three`)));
    assert.equal(rows.filter(r => r.event === 'shutdown').length, starts.length);
    for (const member of [...Object.keys(actions), 'Fault']) {
      const expert = starts.find(r => r.member === `Team.${member}`);
      assert.equal(expert?.parent, 'Team');
      assert.equal(expert?.root, team.root);
      assert.equal(expert?.cwd, team.cwd);
    }
    if (isolated) {
      assert.equal((team.receipt as { actualBackend: string }).actualBackend, 'rcopy');
      assert(!existsSync(team.cwd), 'isolation not cleaned up');
      assert(!existsSync(recovery.cwd) && recovery.cwd !== team.cwd);
      assert(files.shared === null && files.shell === null && files.failed === null);
    } else assert.equal(text(shared).trim(), `${token} three`);
    assert(rows.some(r => r.event === 'request' && r.member === 'Team' && r.feedback && r.tool === 'task'));
    for (const member of ['Beta', 'Review', 'Verify']) assert(results.some(r => r.member === `Team.${member}` && r.text?.includes(`${token} three`)), member);
    assert(results.some(r => r.member === 'Team.Verify' && r.text?.includes('firstsecond')));
    assert(results.some(r => r.member === 'Team.Alpha' && r.tool === 'read' && r.text?.includes('partial')));
    const alpha = results.filter(r => r.member === 'Team.Alpha');
    assert.deepEqual(alpha.slice(0, 2).map(r => r.text?.trim()), [token, token]);
    record(dir, { event: 'duplicate-id', submitted: reentry, observed: alpha.slice(0, 2).map(r => r.call) });
    assert.deepEqual(alpha.filter(r => r.tool === 'write' || r.tool === 'edit').map(r => (r.shared as string)?.trim()),
      ['draft', 'one', 'two', 'three'].map(stage => `${token} ${stage}`));
    for (const name of ['read', 'write', 'edit', 'bash']) {
      const ok = alpha.filter(r => !r.error && r.tool === name);
      assert(ok.length >= 2 && ok.every(r => rows.some(end => end.call === r.call && end.event === 'tool_execution_end' && !end.error)), name);
    }
    assert(alpha.some(r => r.tool === 'bash' && r.error && r.text?.includes('exit code 3')));
    const firstRead = rows.findIndex(r => r.member === 'Team.Beta' && r.event === 'tool_result');
    assert(firstRead >= 0 && firstRead < rows.findIndex(r => r.member === 'Team.Alpha' && r.event === 'end'));
    assert.equal(results.filter(r => r.member === 'Team.Review' && r.tool === 'read' && !r.error).length, 2);
  } finally {
    clearTimeout(timeout);
    jobs.close();
    server.stop(true);
    if (proc.exitCode === null) proc.kill();
  }
}

if (import.meta.main) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'conductor-t001-')));
  console.log(`T001 evidence: ${dir}`);
  const selected = scenarios.filter(s => !process.argv[2] || s === process.argv[2]);
  assert(selected.length, `Expected ${scenarios.join(', ')}`);
  for (const scenario of selected) {
    try {
      const observation = await run(join(dir, scenario), scenario);
      console.log(observation ? `CONTROL ${scenario}: ${observation}` : `PASS ${scenario}`);
    } catch (e) {
      console.error(scenario, e);
      process.exitCode = 1;
    }
  }
}
