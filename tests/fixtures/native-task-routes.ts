import { strict as assert } from 'node:assert';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createAgentSession, SessionManager, type ExtensionFactory } from '@oh-my-pi/pi-coding-agent';
import { namespaceSessionId } from '@oh-my-pi/pi-coding-agent/eval/js/index';
import { disposeAllVmContexts, hasLiveVmContext } from '@oh-my-pi/pi-coding-agent/eval/js/context-manager';
import { defaultEvalSessionId } from '@oh-my-pi/pi-coding-agent/eval/session-id';
import { shutdownAll as shutdownLsp } from '@oh-my-pi/pi-coding-agent/lsp/client';
import { globalSession } from '../../bin/session.ts';
import { completeRouteStartup, consumeRoute, nativeWorkspaceResourceDisposer, registerNativeParent,
  type NativeRouteContext, type NativeTask, type Route } from '../../src/host/route.ts';

interface Call { name: string; args: Record<string, unknown> }
interface Chat { messages: { role: string; content?: unknown; tool_call_id?: string }[]; tools?: { function: { name: string } }[] }
const root = process.env.TEST_ROOT!;
const profile = process.env.PI_CODING_AGENT_DIR!;
const real = join(root, 'real');
const north = join(root, 'north');
const south = join(root, 'south');
const mountByTask = new Map([['North', north], ['South', south],
  ...['Temporary', 'BuiltIn', 'Named'].map(name => [name, join(root, name)] as const)]);
const views = new Map<string, { cwd: string; tools: string[] }>();
const accepted: NativeTask[] = [];
const completed = new Set<string>();
const entered = Promise.withResolvers<void>();
for (const dir of [real, ...mountByTask.values()]) mkdirSync(dir, { recursive: true });
mkdirSync(join(profile, 'agents'), { recursive: true });
writeFileSync(join(profile, 'agents', 'named.md'), '---\nname: named\ndescription: Named fixture role\n---\nNamed fixture instructions.\n');
const skill = join(real, '.omp', 'skills', 'routing-check');
mkdirSync(skill, { recursive: true });
writeFileSync(join(skill, 'SKILL.md'), '---\nname: routing-check\ndescription: Route integration check\n---\nRead the fixture reference.\n');
writeFileSync(join(skill, 'ref.md'), 'NATIVE_SKILL_REFERENCE\n');
const builtIn = mountByTask.get('BuiltIn')!;
mkdirSync(join(builtIn, 'ast'));
for (const name of ['one.ts', 'two.ts']) writeFileSync(join(builtIn, 'ast', name), 'console.log("before");\n');
const lsp = process.env.TEST_NATIVE_LSP === 'gopls';
const goFiles = { 'definition.go': 'package fixture\n\nconst routeBefore = 7\n',
  'reference.go': 'package fixture\n\nconst routeUse = routeBefore + 1\n' };
if (lsp) {
  writeFileSync(join(builtIn, 'go.mod'), 'module example.test/routefixture\n\ngo 1.23.0\n');
  for (const [file, text] of Object.entries(goFiles)) {
    writeFileSync(join(builtIn, file), text);
    writeFileSync(join(real, file), text);
  }
}
const named = mountByTask.get('Named')!;
writeFileSync(join(named, 'service.ts'), 'await Bun.write("native-service.txt", "Named"); console.log("ROUTE_READY");\n');

const taskItem = (name: string, agent?: string) => ({ name, ...(agent && { agent }), task: `RouteFixture:${name}`,
  solutionSpace: 'Use the authorized working directory.' });
const calls = new Map<string, Call[]>();
for (const name of mountByTask.keys()) {
  calls.set(name, [{ name: 'write', args: { path: 'native-cwd.txt', content: name } },
    { name: 'read', args: { path: 'native-cwd.txt' } }]);
}
calls.get('North')!.push({ name: 'task', args: { context: 'Independent branches', tasks: [
  taskItem('South'), taskItem('Temporary'), taskItem('BuiltIn', 'scout'), taskItem('Named', 'named'), taskItem('Denied'),
] } });
calls.get('North')!.push({ name: 'eval', args: { language: 'js',
  code: 'await tool.write({path: "coordinator-eval.txt", content: "North"})' } });
calls.get('Temporary')!.push({ name: 'read', args: { path: 'skill://routing-check/ref.md' } },
  { name: 'eval', args: { language: 'js', code: 'await tool.write({path: "nested.txt", content: "nested native eval"})' } });
calls.get('BuiltIn')!.push(
  { name: 'ast_edit', args: { paths: ['ast/*.ts'], ops: [{ pat: 'console.log("before")', out: 'console.log("after")' }] } },
  { name: 'resolve', args: { reason: 'Apply the native preview to both matched files.' } });
if (lsp) calls.get('BuiltIn')!.push({ name: 'lsp', args: { action: 'rename', file: 'definition.go', line: 3,
  symbol: 'routeBefore', new_name: 'routeAfter', apply: true } });
calls.get('Named')!.push({ name: 'bash', args: { command: 'bun run service.ts', name: 'route-probe-service', pty: false,
  ready: { log: 'ROUTE_READY', timeout: 2 } } });
const turns = new Map<string, number>();
const initialPrompts = new Map<string, string>();
const responses = new Map<string, string[]>();
let failure: unknown;
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: async request => {
  if (new URL(request.url).pathname !== '/v1/chat/completions') return new Response(null, { status: 404 });
  try {
    const chat = await request.json() as Chat;
    const text = JSON.stringify(chat.messages.filter(message => message.role === 'user').map(message => message.content));
    const actor = chat.tools?.length ? /RouteFixture:(\w+)/.exec(text)?.[1] : undefined;
    const step = actor ? turns.get(actor) ?? 0 : 0;
    const call = actor ? calls.get(actor)?.[step] : undefined;
    if (actor) {
      assert.notEqual(actor, 'Denied', 'A native before_subagent_spawn denial must stop the launch');
      if (step === 0) {
        initialPrompts.set(actor, JSON.stringify(chat.messages.filter(m => m.role === 'system' || m.role === 'developer')));
      }
      turns.set(actor, step + 1);
      responses.set(actor, chat.messages.filter(message => message.role === 'tool').map(message => JSON.stringify(message.content)));
    }
    if (call) assert(chat.tools?.some(tool => tool.function.name === call.name), `${actor} cannot call ${call.name}`);
    const id = `route_${actor ?? 'aux'}_${step}`;
    const chunk = (delta: object, finish_reason: string | null = null) => `data: ${JSON.stringify({ id, model: 'probe',
      object: 'chat.completion.chunk', created: 1, choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
    const delta = call ? { tool_calls: [{ index: 0, id, type: 'function',
      function: { name: call.name, arguments: JSON.stringify(call.args) } }] } : { content: 'fixture finished' };
    return new Response(chunk({ role: 'assistant' }) + chunk(delta) + chunk({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } });
  } catch (error) { failure = error; return Response.json({ error: { message: String(error) } }, { status: 400 }); }
} });
writeFileSync(join(profile, 'config.yml'), JSON.stringify({ modelRoles: {
  default: 'route/probe:off', task: 'route/probe:off', smol: 'route/probe:off', slow: 'route/probe:off',
}, task: { batch: true, structured: false, maxRecursionDepth: 2, workerThreads: 0, prewalk: false,
  completionProbe: false, peerMessaging: false, isolation: { enabled: true } }, tools: { commands: false }, launch: { enabled: true },
  lsp: { shared: false }, startup: { checkUpdate: false, setupWizard: false } }));
writeFileSync(join(profile, 'models.yml'), JSON.stringify({ providers: { route: {
  baseUrl: `${server.url}v1`, api: 'openai-completions', auth: 'none',
  models: [{ id: 'probe', name: 'Routing probe', contextWindow: 64000, maxTokens: 2048, supportsTools: true }],
} } }));

function bind(ctx: NativeRouteContext) {
  return registerNativeParent(ctx, task => {
    accepted.push(task);
    const cwd = mountByTask.get(task.name);
    assert(cwd, `Unscheduled native item: ${task.name}`);
    const base = { member: task.member, parent: ctx.agent.id,
      parentSid: ctx.sessionManager.getSessionId(), parentCwd: ctx.cwd, role: task.role, cwd, callId: task.callId, itemIndex: task.itemIndex };
    const route: Route = ctx.agent.depth === 0 ? { ...base, kind: 'coordinator', goalId: task.name,
      lease: { goalId: task.name, runEpoch: 1, session: base.parentSid }, provider: 'fixture', rootIdentity: 'real', diskIdentity: cwd, generation: 1 }
      : { ...base, kind: 'expert', teamId: 'North', provider: 'fixture', attempt: {
        id: task.name, member: task.member, group: task.name, attemptId: task.name, authRev: 1, runEpoch: 1,
        parentSid: base.parentSid, state: 'starting', role: task.role, session: ctx.agent.id, phase: 'work', version: 1,
      } };
    return { route, terminal(result, invoked, cleanupError) {
      if (cleanupError || !invoked || result?.exitCode !== 0) {
        entered.reject(new Error(`Native run ${task.name} failed: ${String(cleanupError ?? result?.error ?? result?.exitCode)}`));
      }
      completed.add(task.name);
      if (completed.size === mountByTask.size) entered.resolve();
    } };
  });
}

let coordinatorReleasedEval = false;
const observe: ExtensionFactory = pi => {
  let stop: (() => void) | undefined;
  pi.on('before_subagent_spawn', event => event.spawnKey?.endsWith('.Denied')
    ? { block: true, reason: 'Native spawn hook refused this item' } : undefined);
  pi.on('session_start', (_event, ctx) => {
    if (ctx.agent.kind === 'main') return;
    const route = consumeRoute(ctx);
    const name = [...mountByTask].find(([, cwd]) => cwd === route.cwd)?.[0];
    assert(name);
    views.set(name, { cwd: ctx.cwd, tools: pi.getActiveTools() });
    if (route.kind === 'coordinator') stop = bind(ctx);
    completeRouteStartup(ctx);
  });
  pi.on('session_shutdown', async (_event, ctx) => {
    const dispose = nativeWorkspaceResourceDisposer(ctx);
    stop?.();
    if (ctx.cwd !== north) return;
    try {
      const key = namespaceSessionId(defaultEvalSessionId({ cwd: ctx.cwd, getSessionFile: () => ctx.sessionManager.getSessionFile() ?? null }));
      assert(hasLiveVmContext(key), 'The coordinator must still own a real eval kernel at session_shutdown entry.');
      assert(dispose, 'The authenticated coordinator must receive its native resource disposer.');
      await dispose();
      assert(!hasLiveVmContext(key), 'Native eval must release before the Conductor owner can close its mount.');
      coordinatorReleasedEval = true;
    } catch (error) { entered.reject(error); }
  });
};

const { settings, close } = await globalSession(real);
const sessionManager = SessionManager.inMemory(real);
const { session } = await createAgentSession({ cwd: real, agentDir: profile, settings,
  sessionManager, enableMCP: false, disableExtensionDiscovery: true, extensions: [observe] });
const release = bind({ agent: { id: 'Main', kind: 'main', name: 'Main', depth: 0 }, sessionManager, cwd: real });
try {
  const task = session.agent.state.tools.find(tool => tool.name === 'task');
  assert(task, 'Main has the native task tool');
  const write = session.agent.state.tools.find(tool => tool.name === 'write');
  assert(write, 'Main has the native write tool');
  await write.execute('main-write', { path: 'native-cwd.txt', content: 'Main' });
  const mainEval = session.agent.state.tools.find(tool => tool.name === 'eval');
  assert(mainEval, 'Main has the native eval tool');
  const mainKey = namespaceSessionId(defaultEvalSessionId({ cwd: real, getSessionFile: () => sessionManager.getSessionFile() ?? null }));
  const warmed = await mainEval.execute('main-eval', { language: 'js', code: 'print("retain Main kernel")' });
  assert(!warmed.isError && hasLiveVmContext(mainKey));
  const anonymous = await task.execute('missing-team-name', { context: 'Separate team directories', tasks: [
    { task: 'Anonymous team', solutionSpace: 'Fixture' },
  ] });
  assert(anonymous.isError, JSON.stringify(anonymous.content));
  const refused = await task.execute('parallel-teams', { context: 'Separate team directories', tasks: [taskItem('North'), taskItem('South')] });
  assert(refused.isError && JSON.stringify(refused.content).includes('only one coordinator'));
  assert.equal(accepted.length, 0);
  const launched = await task.execute('one-coordinator', { context: 'Supervise both teams', tasks: [taskItem('North')] });
  assert(!launched.isError, JSON.stringify(launched.content));
  const deadline = Promise.withResolvers<void>();
  const timeout = setTimeout(() => deadline.reject(new Error(JSON.stringify({ accepted: accepted.map(item => item.name),
    views: [...views], turns: [...turns], responses: [...responses], failure: String(failure),
    jobs: session.asyncJobManager?.getAllJobs().map(job => [job.id, job.status, job.resultText]) }))), lsp ? 9_000 : 5_000);
  try { await Promise.race([entered.promise, deadline.promise]); }
  finally { clearTimeout(timeout); }
  if (failure) throw failure;
  for (const name of mountByTask.keys()) {
    const instructions = initialPrompts.get(name)!;
    const coordinator = name === 'North';
    assert(instructions.includes(coordinator ? 'Supervise both teams' : 'Independent branches'), `${name} lost its batch brief`);
    assert(!instructions.includes(coordinator ? 'Independent branches' : 'Supervise both teams'), `${name} received another batch's brief`);
    if (coordinator) {
      assert(!instructions.includes('Worker agent: delegated tasks.'), 'Coordinator was instructed to act as a worker');
      assert(instructions.includes('# Conductor · Coordinator'));
    } else {
      assert(instructions.includes('# Conductor · Expert'));
    }
  }
  assert(initialPrompts.get('Named')!.includes('Named fixture instructions.'));
  assert(initialPrompts.get('Temporary')!.includes('Worker agent: delegated tasks.'));
  assert(coordinatorReleasedEval);
  assert.equal(readFileSync(join(north, 'coordinator-eval.txt'), 'utf8'), 'North');
  assert(hasLiveVmContext(mainKey), 'The coordinator disposer must leave Main’s native eval kernel alone.');
  console.log('Native coordinator released its retained eval while Main kept its own.');
  assert.equal(readFileSync(join(real, 'native-cwd.txt'), 'utf8'), 'Main');
  for (const [name, dir] of mountByTask) assert.equal(readFileSync(join(dir, 'native-cwd.txt'), 'utf8'), name);
  assert(responses.get('Temporary')?.some(reply => reply.includes('NATIVE_SKILL_REFERENCE')));
  assert.equal(readFileSync(join(mountByTask.get('Temporary')!, 'nested.txt'), 'utf8'), 'nested native eval');
  for (const name of ['one.ts', 'two.ts']) assert.equal(readFileSync(join(builtIn, 'ast', name), 'utf8'), 'console.log("after");\n');
  if (lsp) {
    assert(responses.get('BuiltIn')?.some(reply => reply.includes('Applied rename')), JSON.stringify(responses.get('BuiltIn')));
    for (const [file, text] of Object.entries(goFiles)) {
      assert.deepEqual(readFileSync(join(builtIn, file)), Buffer.from(text.replaceAll('routeBefore', 'routeAfter')));
      assert.deepEqual(readFileSync(join(real, file)), Buffer.from(text));
    }
    console.log('Native gopls applied the branch rename to both Go files without changing Main.');
  }
  assert.equal(readFileSync(join(named, 'native-service.txt'), 'utf8'), 'Named');
  assert.equal(accepted.find(item => item.name === 'North')?.member, 'North');
  assert.equal(accepted.find(item => item.name === 'Temporary')?.member, 'North.Temporary');
  assert.equal(accepted.find(item => item.name === 'Named')?.assignment, 'RouteFixture:Named');
  assert(!accepted.some(item => item.name === 'Denied'));
  for (const name of ['Temporary', 'BuiltIn', 'Named']) {
    const tools = views.get(name)!.tools;
    assert(tools.includes('read') && tools.includes('write') && tools.includes('eval'));
    assert.deepEqual([...tools].sort(), [...views.get('Temporary')!.tools].sort());
    assert(responses.get(name)?.some(reply => reply.includes(name)));
  }
  console.log('Native task used five assigned directories; Main stayed in the real cwd and expert tools matched.');
} catch (error) {
  console.error(error);
  throw error;
} finally {
  server.stop(true);
  release();
  close();
  await disposeAllVmContexts();
  await session.dispose();
  if (lsp) await shutdownLsp();
}
// OMP's process-wide integration timers remain available to an embedding CLI.
process.exit(0);
