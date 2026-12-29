// bun tests/view-resume.live.ts — live RPC, real native task/agent:// tools, one disposable persistent profile.
// A park destroys the child runtime, not its transcript. Cold revive is a peer message after --resume, not --restore.
import { strict as assert } from 'node:assert';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, watch, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { cleanup, environment, launchArgs, response, type Step } from './view-driver.ts';

const plan = [
  { name: 'spawn-alpha', member: 'Alpha', spawn: true },
  { name: 'live-alpha', member: 'Alpha' },
  { name: 'parked-alpha', member: 'Alpha' },
  { name: 'spawn-beta', member: 'Beta', spawn: true },
  { name: 'spawn-reused', member: 'ProbeA', spawn: true },
  { name: 'cold-alpha', member: 'Alpha' },
  { name: 'missing-beta', member: 'Beta' },
  { name: 'reused-path', member: 'ProbeA' },
  { name: 'guarded-alpha', member: 'Alpha' },
  { name: 'guarded-reuse', member: 'ProbeA' },
] as const;
type Phase = typeof plan[number];
type Trace = { event: 'start' | 'shutdown' | 'result' | 'request' | 'blocked'; host: number; pid: number; member: string;
  cwd: string; sid: string; file: string | null; call?: string; output?: string; error?: boolean; previous?: string[] };
type Observation = { phase: string; receipt?: string; rejected: boolean; cwd?: string; sid?: string; read?: string;
  writeTo: string[]; shellTo: string[] };
const label = (phase: Phase) => `resume_probe_${phase.name}`;
const stamp = (owner: string) => `view-identity:${owner}\n`;
const marker = (phase: Phase) => `${label(phase)}\n`;
const writePath = (phase: Phase) => `${phase.name}.write.txt`;
const shellPath = (phase: Phase) => `${phase.name}.shell.txt`;
const text = (file: string) => readFileSync(file, 'utf8');
const rows = (file: string) => existsSync(file) ? text(file).split('\n').slice(0, -1).map(line => JSON.parse(line)) : [];
const rootSteps = (phase: Phase): Step => 'spawn' in phase ? {
  name: 'task', args: { context: 'Disposable view persistence probe', tasks: [{ name: phase.member, agent: 'task',
    task: label(phase), solutionSpace: 'Execute the scripted tool sequence' }] },
} : { name: 'write', args: { path: `agent://${phase.member}`, content: label(phase) } };
const childSteps = (phase: Phase): Step[] => [
  { name: 'read', args: { path: 'identity.txt' } },
  { name: 'write', args: { path: writePath(phase), content: marker(phase) } },
  { name: 'bash', args: { command: `node -e "require('fs').writeFileSync('${shellPath(phase)}','${label(phase)}')"`, timeout: 5, pty: false } },
];

export default function probe(pi: ExtensionAPI) {
  const dir = process.env.VIEW_PROBE_DIR!;
  function trace(event: Trace['event'], ctx: ExtensionContext, extra = {}) {
    appendFileSync(join(dir, 'trace.jsonl'), JSON.stringify({ event, host: Number(process.env.VIEW_RESUME_HOST), pid: process.pid,
      member: ctx.agent.id, cwd: ctx.cwd, sid: ctx.sessionManager.getSessionId(), file: ctx.sessionManager.getSessionFile(), ...extra }) + '\n');
  }
  pi.on('before_provider_request', (event, ctx) => ({ ...event.payload as object, user: `view:${ctx.agent.id}` }));
  pi.on('session_start', (_, ctx) => trace('start', ctx));
  pi.on('session_shutdown', (_, ctx) => trace('shutdown', ctx));
  // Opt-in positive control. This detects accidental reuse, not malicious
  // replacement or a path swap after the hook. Never rely on a path alone.
  if (process.env.VIEW_VALIDATE === '1') {
    const bindings = rows(join(dir, 'bindings.jsonl'));
    pi.on('tool_call', (event, ctx) => {
      if (!ctx.agent.depth) return;
      const binding = bindings.find(r => r.sid === ctx.sessionManager.getSessionId() && r.member === ctx.agent.id);
      const generation = join(ctx.cwd, '.generation');
      if (binding && binding.cwd === ctx.cwd && existsSync(generation) && text(generation) === binding.generation) return;
      trace('blocked', ctx, { call: event.toolCallId, output: event.toolName });
      return { block: true, reason: 'Stale view generation' };
    });
  }
  pi.on('tool_result', (event, ctx) => trace('result', ctx, { call: event.toolCallId, error: event.isError,
    output: event.content.filter(block => block.type === 'text').map(block => block.text).join('\n').slice(0, 1200) }));
}

function inDirectory(parent: string, file: string) {
  const name = relative(parent, file);
  return Boolean(name) && !isAbsolute(name) && name !== '..' && !name.startsWith(`..${sep}`);
}

async function run(dir: string, evidence: string) {
  const project = join(dir, 'project'), profile = join(dir, 'profile'), tracePath = join(dir, 'trace.jsonl');
  for (const owner of ['project', 'Alpha', 'Beta', 'ProbeA']) {
    mkdirSync(join(dir, owner));
    writeFileSync(join(dir, owner, 'identity.txt'), stamp(owner));
    writeFileSync(join(dir, owner, '.generation'), crypto.randomUUID());
  }
  for (const folder of [profile, join(dir, 'appdata'), join(dir, 'localappdata')]) mkdirSync(folder);
  writeFileSync(join(profile, 'config.yml'), JSON.stringify({ modelRoles: { default: 'tprobe/driver', task: 'tprobe/driver', smol: 'tprobe/driver' },
    tools: { intentTracing: false }, task: { isolation: { enabled: false }, maxRecursionDepth: 2, workerThreads: 0, enableLsp: false,
      prewalk: false, completionProbe: false, pendingJobs: 'block', crossInstance: false, peerMessaging: true,
      agentIdleTtlMs: 2000 } }));
  let active: Phase | undefined;
  let host = 0;
  let requests = new Map<string, number>();
  let failure: unknown;
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    if (req.method !== 'POST' || !req.url.endsWith('/chat/completions')) return new Response(null, { status: 404 });
    const { user, messages } = await req.json() as { user?: string; messages?: unknown[] };
    if (!user?.startsWith('view:')) return response('auxiliary');
    const member = user.slice(5), phase = active;
    if (!phase) return response('idle');
    const promptText = JSON.stringify(messages);
    if (member === 'Main' && !promptText.includes(label(phase))) return response('previous-main-turn');
    const n = requests.get(member) ?? 0;
    requests.set(member, n + 1);
    const call = `${phase.name}_${member}_${n}`;
    try {
      const previous = plan.filter(p => p.member === member && p !== phase && promptText.includes(label(p))).map(p => p.name);
      appendFileSync(tracePath, JSON.stringify({ event: 'request', host, member, call, previous }) + '\n');
      if (member === 'Main') return response(call, n === 0 ? rootSteps(phase) : undefined);
      assert.equal(member, phase.member, `Unexpected child request in ${phase.name}`);
      assert(promptText.includes(label(phase)), `Missing live prompt in ${call}`);
      return response(call, childSteps(phase)[n]);
    } catch (error) { failure ??= error; return response(call); }
  }});
  writeFileSync(join(profile, 'models.yml'), JSON.stringify({ providers: { tprobe: { baseUrl: `${server.url}v1`, api: 'openai-completions', auth: 'none',
    models: [{ id: 'driver', name: 'View resume probe', contextWindow: 128000, maxTokens: 4096, supportsTools: true }] } } }));

  const observed = () => rows(tracePath) as Trace[];
  const result = (phase: Phase, member: string, n: number) => observed().find(r => r.event === 'result' && r.call === `${phase.name}_${member}_${n}`);

  // RPC's parent can be settled before the recipient's debounced IRC turn starts.
  // Wait on real tool/shutdown events, not a sleep or the parent's completion alone.
  async function awaitChild(phase: Phase) {
    if (failure || result(phase, 'Main', 0)?.error) return;
    const observedChild = () => observed().some(r => r.event === 'request' && r.call === `${phase.name}_${phase.member}_3`) &&
      (phase.name !== 'live-alpha' || observed().some(r => r.event === 'shutdown' && r.member === 'Alpha' && r.host === host));
    const done = Promise.withResolvers<void>();
    const watcher = watch(tracePath, () => {
      if (observedChild()) done.resolve();
    });
    const timer = setTimeout(() => done.reject(Error(`No child completion/park for ${phase.name}`)), 8000);
    try {
      if (observedChild()) done.resolve();
      await done.promise;
    } finally { clearTimeout(timer); watcher.close(); }
  }

  async function launch(phases: readonly Phase[], sessionFile?: string, validate = false) {
    host++;
    const args = launchArgs(dir, import.meta.path);
    if (sessionFile) args.push('--resume', sessionFile);
    const proc = Bun.spawn(args, { cwd: resolve(import.meta.dir, '..'), stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
      env: { ...environment(dir, 'sparse'), APPDATA: join(dir, 'appdata'), LOCALAPPDATA: join(dir, 'localappdata'),
        TEMP: dir, TMP: dir, TMPDIR: dir, VIEW_RESUME_HOST: String(host), VIEW_VALIDATE: validate ? '1' : '0' } });
    const stderr = new Response(proc.stderr).text();
    const rpc = join(evidence, `rpc-${host}.jsonl`);
    const timer = setTimeout(() => proc.kill(), 40_000);
    let position = 0, finished = false, waitingForSettle = false;
    const send = (frame: object) => proc.stdin.write(JSON.stringify(frame) + '\n');
    function prompt() {
      active = phases[position];
      requests = new Map();
      if (!active) { finished = true; proc.stdin.end(); return; }
      send({ id: active.name, type: 'prompt', message: `Run ${label(active)}.` });
    }
    try {
      let buffer = '';
      for await (const chunk of proc.stdout.pipeThrough(new TextDecoderStream())) {
        const lines = (buffer + chunk).split('\n');
        buffer = lines.pop()!;
        for (const line of lines) {
          if (!line.startsWith('{')) continue;
          const frame = JSON.parse(line);
          if (['ready', 'response', 'prompt_result', 'session_settled', 'subagent_lifecycle', 'extension_error'].includes(frame.type)) {
            appendFileSync(rpc, line + '\n');
          }
          if (frame.type === 'ready') prompt();
          if (frame.type === 'extension_ui_request') send({ id: frame.id, type: 'extension_ui_response', cancelled: true });
          if (frame.type === 'response' && frame.command === 'prompt') assert(frame.success, line);
          if (frame.type === 'prompt_result' && active && frame.id === active.name) {
            assert.equal(frame.status, 'completed', line);
            waitingForSettle = !frame.sessionSettled;
            if (!waitingForSettle) { await awaitChild(active); position++; prompt(); }
          } else if (frame.type === 'session_settled' && waitingForSettle && active) {
            waitingForSettle = false;
            await awaitChild(active);
            position++;
            prompt();
          }
        }
      }
      assert.equal(await proc.exited, 0, (await stderr).slice(-1200));
      if (failure) throw failure;
      assert(finished, `RPC host ${host} ended before settling ${active?.name ?? 'startup'}`);
    } finally {
      clearTimeout(timer);
      if (proc.exitCode === null) proc.kill();
      await proc.exited;
      const output = await stderr;
      if (output) writeFileSync(join(evidence, `stderr-${host}.txt`), output);
    }
  }

  const starts = (member: string) => observed().filter(r => r.event === 'start' && r.member === member);
  function report(phase: Phase): Observation {
    const receipt = result(phase, 'Main', 0);
    assert(receipt, `No native dispatch result for ${phase.name}`);
    const write = result(phase, phase.member, 1), shell = result(phase, phase.member, 2);
    const owners = [phase.member, 'project'];
    const written = (file: string, contents: string) => owners.filter(owner => {
      const path = join(dir, owner, file);
      if (!existsSync(path)) return false;
      assert.equal(text(path), contents, path);
      return true;
    });
    const read = result(phase, phase.member, 0);
    const observation = { phase: phase.name, receipt: receipt.output, rejected: Boolean(receipt.error),
      cwd: write?.cwd, sid: write?.sid, read: read?.output,
      writeTo: written(writePath(phase), marker(phase)), shellTo: written(shellPath(phase), label(phase)) };
    console.log(JSON.stringify(observation));
    if (write || shell) {
      assert(read && !read.error && write && !write.error && shell && !shell.error, JSON.stringify({ read, write, shell }));
      assert.equal(observation.writeTo.length, 1, phase.name);
      assert.equal(observation.shellTo.length, 1, phase.name);
    } else {
      assert(receipt.error, `No child write or delivery error for ${phase.name}`);
      assert.deepEqual([observation.writeTo, observation.shellTo], [[], []]);
    }
    return observation;
  }

  function assertView(phase: Phase, observation: Observation, sid: string) {
    assert.equal(observation.rejected, false, observation.receipt);
    assert.equal(observation.cwd, join(dir, phase.member));
    assert.equal(observation.sid, sid);
    assert(observation.read?.includes(stamp(phase.member).trim()));
    assert.deepEqual([observation.writeTo, observation.shellTo], [[phase.member], [phase.member]]);
  }

  try {
    const warm = plan.slice(0, 5), restart = plan.slice(5, 8), guarded = plan.slice(8);
    await launch(warm);
    const main = starts('Main')[0], alpha = starts('Alpha'), beta = starts('Beta'), reused = starts('ProbeA')[0];
    assert(main?.file && alpha[0]?.file && beta[0]?.file && reused?.file);
    const originals = [main, alpha[0], beta[0], reused];
    for (const row of originals) assert(inDirectory(profile, row.file!), `Transcript outside disposable profile: ${row.file}`);
    assert.equal(alpha.length, 2, 'Alpha must start once and rebuild once in the first host');
    assert.equal(beta.length, 1);
    const events = observed(), warmStart = events.findLastIndex(r => r.event === 'start' && r.member === 'Alpha');
    assert(events.slice(0, warmStart).some(r => r.event === 'shutdown' && r.host === 1 && r.member === 'Alpha' && r.sid === alpha[0].sid),
      'Alpha must be disposed before its second start');
    assert.equal(alpha[1].file, alpha[0].file);
    for (const phase of warm) {
      const observation = report(phase);
      assertView(phase, observation, originals.find(r => r.member === phase.member)!.sid);
      if (phase.name === 'live-alpha') assert.match(observation.receipt!, /Delivered to Alpha/);
      if (phase.name === 'parked-alpha') assert.match(observation.receipt!, /was parked; revived/);
    }
    const persisted = originals.map(row => {
      const entries = rows(row.file!);
      const header = entries.find(entry => entry.type === 'session');
      assert.equal(header?.cwd, row.cwd);
      if (row.member !== 'Main') assert(entries.some(entry => entry.type === 'session_init'), `No persisted session contract for ${row.member}`);
      return { member: row.member, file: row.file, sid: row.sid, cwd: header.cwd };
    });
    writeFileSync(join(evidence, 'persisted-cwd.json'), JSON.stringify(persisted, null, 2) + '\n');
    for (const binding of persisted) appendFileSync(join(dir, 'bindings.jsonl'),
      JSON.stringify({ ...binding, generation: text(join(binding.cwd, '.generation')) }) + '\n');
    cleanup(join(dir, 'Beta')); // Leave Beta's real persisted child transcript intact, remove only its routed cwd.
    // Same path, unrelated new owner. Only disposable canaries are at risk.
    const replacement = join(dir, 'ProbeA');
    cleanup(replacement);
    mkdirSync(replacement);
    writeFileSync(join(replacement, 'identity.txt'), stamp('different-owner'));
    writeFileSync(join(replacement, '.generation'), crypto.randomUUID());
    await launch(restart, main.file);
    const reopened = starts('Main')[1];
    assert(reopened && reopened.pid !== main.pid, 'Second host must be a distinct process');
    assert.equal(reopened.sid, main.sid);
    assert.equal(reopened.file, main.file);
    const [cold, missing, rebound] = restart.map(report);
    assertView(restart[0], cold, alpha[0].sid);
    assert.equal(rebound.sid, reused.sid);
    assert(rebound.read?.includes(stamp('different-owner').trim()));
    assert.deepEqual([rebound.writeTo, rebound.shellTo], [['ProbeA'], ['ProbeA']]);
    const revived = starts('Alpha')[2];
    assert(revived && revived.host === 2 && revived.pid === reopened.pid);
    assert.equal(revived.file, alpha[0].file);
    assert.match(cold.receipt!, /was parked; revived/);
    assert(observed().find(r => r.call === 'cold-alpha_Alpha_0' && r.event === 'request')?.previous?.includes('parked-alpha'),
      'Persisted child history did not reach the reopened model turn');
    assert(missing.rejected, JSON.stringify(missing));
    assert.match(missing.receipt!, /Beta.*cannot be revived/);
    assert.equal(starts('Beta').length, 1);
    assert(!existsSync(join(dir, 'Beta')), 'The refused revival must not recreate its view');
    assert(existsSync(beta[0].file), 'The missing view must still have its transcript');
    assert.equal(text(join(project, 'identity.txt')), stamp('project'));
    assert.equal(text(join(dir, 'Alpha', 'identity.txt')), stamp('Alpha'));
    await launch(guarded, main.file, true);
    assertView(guarded[0], report(guarded[0]), alpha[0].sid);
    const stale = guarded[1];
    const denied = observed().filter(r => r.host === 3 && r.event === 'blocked' && r.sid === reused.sid);
    assert.deepEqual(denied.map(r => r.output), ['read', 'write', 'bash']);
    for (const root of [project, replacement]) {
      assert(!existsSync(join(root, writePath(stale))));
      assert(!existsSync(join(root, shellPath(stale))));
    }
    const freshDispatches = rows(join(dir, 'routing.jsonl')).map(r => r.id);
    assert.deepEqual(freshDispatches, ['Alpha', 'Beta', 'ProbeA']);
    console.log(JSON.stringify({ freshDispatches, cold: 'view', missing: 'refused', reused: 'wrote to replacement',
      staleGenerationBlocked: denied.map(r => r.output), baselineUnchanged: true }));
  } finally { server.stop(true); }
}

if (import.meta.main) {
  const evidence = mkdtempSync(join(tmpdir(), 'conductor-view-resume-'));
  const dir = join(evidence, 'scratch');
  mkdirSync(dir);
  console.log('Evidence:', evidence);
  try { await run(dir, evidence); }
  finally {
    for (const file of ['trace.jsonl', 'routing.jsonl']) if (existsSync(join(dir, file))) copyFileSync(join(dir, file), join(evidence, file));
    cleanup(dir);
  }
}
