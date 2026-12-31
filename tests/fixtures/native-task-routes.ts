import { strict as assert } from 'node:assert';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createAgentSession, SessionManager, type ExtensionFactory } from '@oh-my-pi/pi-coding-agent';
import { namespaceSessionId } from '@oh-my-pi/pi-coding-agent/eval/js/index';
import { disposeAllVmContexts, hasLiveVmContext } from '@oh-my-pi/pi-coding-agent/eval/js/context-manager';
import { defaultEvalSessionId } from '@oh-my-pi/pi-coding-agent/eval/session-id';
import { shutdownAll as shutdownLsp } from '@oh-my-pi/pi-coding-agent/lsp/client';
import { Settings } from '@oh-my-pi/pi-coding-agent/config/settings';
import { extractSessionInit } from '@oh-my-pi/pi-coding-agent/session/session-manager';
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
  ...['West', 'East', 'Central', 'Temporary', 'BuiltIn', 'Named'].map(name => [name, join(root, name)] as const)]);
const views = new Map<string, { cwd: string; tools: string[]; context?: string; isolated?: boolean }>();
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
writeFileSync(join(builtIn, 'read-only.txt'), 'BuiltIn');
const editor = mountByTask.get('Temporary')!;
mkdirSync(join(editor, 'ast'));
for (const name of ['one.ts', 'two.ts']) writeFileSync(join(editor, 'ast', name), 'console.log("before");\n');
const lsp = process.env.TEST_NATIVE_LSP === 'gopls';
const goFiles = { 'definition.go': 'package fixture\n\nconst routeBefore = 7\n',
  'reference.go': 'package fixture\n\nconst routeUse = routeBefore + 1\n' };
if (lsp) {
  writeFileSync(join(editor, 'go.mod'), 'module example.test/routefixture\n\ngo 1.23.0\n');
  for (const [file, text] of Object.entries(goFiles)) {
    writeFileSync(join(editor, file), text);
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
const directBrief = 'Coordinate independent changes';
const streamedBrief = 'Stream two independent reviews';
calls.set('Main', [{ name: 'task', args: { context: streamedBrief, tasks: [taskItem('East'), taskItem('Central')] } }]);
calls.get('North')!.push({ name: 'task', args: { context: 'Independent branches', tasks: [
  taskItem('South'), taskItem('Temporary'), taskItem('BuiltIn', 'scout'), taskItem('Named', 'named'), taskItem('Denied'),
] } });
calls.get('North')!.push({ name: 'eval', args: { language: 'js',
  code: 'await tool.write({path: "coordinator-eval.txt", content: "North"})' } });
calls.get('Temporary')!.push({ name: 'read', args: { path: 'skill://routing-check/ref.md' } },
  { name: 'eval', args: { language: 'js', code: 'await tool.write({path: "nested.txt", content: "nested native eval"})' } });
calls.set('BuiltIn', [{ name: 'read', args: { path: 'read-only.txt' } }]);
calls.get('Temporary')!.push(
  { name: 'ast_edit', args: { paths: ['ast/*.ts'], ops: [{ pat: 'console.log("before")', out: 'console.log("after")' }] } },
  { name: 'resolve', args: { reason: 'Apply the native preview to both matched files.' } });
if (lsp) calls.get('Temporary')!.push({ name: 'lsp', args: { action: 'rename', file: 'definition.go', line: 3,
  symbol: 'routeBefore', new_name: 'routeAfter', apply: true } });
calls.get('Named')!.push({ name: 'bash', args: { command: 'bun run service.ts', name: 'route-probe-service', pty: false,
  ready: { log: 'ROUTE_READY', timeout: 2 } } });
const earlyChild = Promise.withResolvers<void>();
const earlyCoordinators = Promise.withResolvers<void>();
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
      if (actor === 'South') earlyChild.resolve();
      if (step === 0) {
        initialPrompts.set(actor, JSON.stringify(chat.messages.filter(m => m.role === 'system' || m.role === 'developer')));
        if (initialPrompts.has('East') && initialPrompts.has('Central')) earlyCoordinators.resolve();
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
    if ((actor === 'Main' || actor === 'North') && call?.name === 'task') {
      const args = JSON.stringify(call.args);
      // Withhold the closing array until both coordinator items (including index 1)
      // actually reach the model. The nested batch still streams one expert first.
      const end = actor === 'Main' ? args.lastIndexOf(']') : args.indexOf('},{') + 1;
      assert(end > 0);
      return new Response(new ReadableStream({
        async start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode(chunk({ role: 'assistant' }) + chunk({ tool_calls: [{ index: 0, id, type: 'function',
            function: { name: 'task', arguments: args.slice(0, end) } }] })));
          await (actor === 'Main' ? earlyCoordinators.promise : earlyChild.promise);
          controller.enqueue(encoder.encode(chunk({ tool_calls: [{ index: 0, function: { arguments: args.slice(end) } }] }) +
            chunk({}, 'tool_calls') + 'data: [DONE]\n\n'));
          controller.close();
        },
      }), { headers: { 'content-type': 'text/event-stream' } });
    }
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
    const label = task.assignment.replace('RouteFixture:', '');
    const cwd = mountByTask.get(label);
    assert(cwd, `Unscheduled native item: ${task.name}`);
    const base = { member: task.member, parent: ctx.agent.id,
      parentSid: ctx.sessionManager.getSessionId(), parentCwd: ctx.cwd, role: task.role, cwd, callId: task.callId, itemIndex: task.itemIndex };
    const route: Route = ctx.agent.depth === 0 ? { ...base, kind: 'coordinator', goalId: task.name,
      lease: { goalId: task.name, runEpoch: 1, session: base.parentSid }, provider: 'fixture', rootIdentity: 'real', diskIdentity: cwd, generation: 1 }
      : { ...base, kind: 'expert', projectRoot: real, teamId: 'North', provider: 'fixture', attempt: {
        id: task.name, member: task.member, group: task.name, attemptId: task.name, authRev: 1, runEpoch: 1,
        parentSid: base.parentSid, state: 'starting', role: task.role, session: ctx.agent.id, phase: 'work', version: 1,
      } };
    return { route, terminal(result, invoked, cleanupError) {
      if (cleanupError || !invoked || result?.exitCode !== 0) {
        entered.reject(new Error(`Native run ${task.name} failed: ${String(cleanupError ?? result?.error ?? result?.exitCode)}`));
      }
      completed.add(label);
      if (completed.size === mountByTask.size) entered.resolve();
    } };
  });
}

let coordinatorReleasedEval = false;
const observe: ExtensionFactory = pi => {
  let stop: (() => void) | undefined;
  pi.on('before_subagent_spawn', event => event.spawnKey?.endsWith('.DeniedExpert')
    ? { block: true, reason: 'Native spawn hook refused this item' } : undefined);
  pi.on('session_start', (_event, ctx) => {
    if (ctx.agent.kind === 'main') return;
    const route = consumeRoute(ctx);
    const name = [...mountByTask].find(([, cwd]) => cwd === route.cwd)?.[0];
    assert(name);
    const init = extractSessionInit(ctx.sessionManager.getEntries());
    views.set(name, { cwd: ctx.cwd, tools: pi.getActiveTools(), context: init?.context, isolated: init?.isolated });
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

const settings = await Settings.init({ cwd: real });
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
  const deadline = Promise.withResolvers<void>();
  const timeout = setTimeout(() => deadline.reject(new Error(JSON.stringify({ accepted: accepted.map(item => item.name),
    views: [...views], turns: [...turns], responses: [...responses], failure: String(failure),
    jobs: session.asyncJobManager?.getAllJobs().map(job => [job.id, job.status, job.resultText]) }))), lsp ? 9_000 : 5_000);
  const batches = session.prompt('RouteFixture:Main').then(async () => {
    const { task: assignment, solutionSpace } = taskItem('North');
    const launched = await task.execute('parallel-teams', { context: directBrief,
      tasks: [{ task: assignment, solutionSpace }, taskItem('West')] });
    assert(!launched.isError, JSON.stringify(launched.content));
  });
  try { await Promise.race([Promise.all([batches, entered.promise]), deadline.promise]); }
  finally { clearTimeout(timeout); }
  if (failure) throw failure;
  const briefs: Record<string, string> = { East: streamedBrief, Central: streamedBrief, North: directBrief, West: directBrief };
  for (const name of mountByTask.keys()) {
    const matches = accepted.filter(item => item.assignment === `RouteFixture:${name}`);
    assert.equal(matches.length, 1, `${name} must be admitted exactly once`);
    const instructions = initialPrompts.get(name)!;
    const brief = briefs[name] ?? 'Independent branches';
    assert.equal(views.get(name)?.context, brief, `${name} must show its batch brief above the assignment`);
    assert.equal(views.get(name)?.isolated, true, `${name} must not be cold-revivable from the transcript`);
    for (const context of [directBrief, streamedBrief, 'Independent branches']) {
      assert.equal(instructions.includes(context), context === brief, `${name} received the wrong batch brief`);
    }
    if (briefs[name]) {
      assert.equal(matches[0]!.context, brief);
      assert(!instructions.includes('Worker agent: delegated tasks.'), 'Coordinator was instructed to act as a worker');
      assert(instructions.includes('# Conductor · Coordinator'));
    } else {
      assert(instructions.includes('# Conductor · Expert'));
    }
  }
  for (const [first, second] of [['East', 'Central'], ['North', 'West']]) {
    const pair = [first, second].map(name => accepted.find(item => item.assignment === `RouteFixture:${name}`)!);
    assert.deepEqual(pair.map(item => item.itemIndex), [0, 1]);
    assert.equal(pair[0]!.callId, pair[1]!.callId);
    assert.notEqual(pair[0]!.member, pair[1]!.member);
  }
  assert(responses.get('Main')?.some(reply => reply.includes('East') && reply.includes('Central')),
    'Main must receive the native result for both streamed coordinators');
  assert(initialPrompts.get('Named')!.includes('Named fixture instructions.'));
  assert(initialPrompts.get('Temporary')!.includes('Worker agent: delegated tasks.'));
  assert(coordinatorReleasedEval);
  assert.equal(readFileSync(join(north, 'coordinator-eval.txt'), 'utf8'), 'North');
  assert(hasLiveVmContext(mainKey), 'The coordinator disposer must leave Main’s native eval kernel alone.');
  console.log('Native coordinator released its retained eval while Main kept its own.');
  assert.equal(readFileSync(join(real, 'native-cwd.txt'), 'utf8'), 'Main');
  for (const [name, dir] of mountByTask) {
    if (name !== 'BuiltIn') assert.equal(readFileSync(join(dir, 'native-cwd.txt'), 'utf8'), name);
  }
  assert(responses.get('Temporary')?.some(reply => reply.includes('NATIVE_SKILL_REFERENCE')));
  assert.equal(readFileSync(join(mountByTask.get('Temporary')!, 'nested.txt'), 'utf8'), 'nested native eval');
  for (const name of ['one.ts', 'two.ts']) assert.equal(readFileSync(join(editor, 'ast', name), 'utf8'), 'console.log("after");\n');
  if (lsp) {
    assert(responses.get('Temporary')?.some(reply => reply.includes('Applied rename')), JSON.stringify(responses.get('Temporary')));
    for (const [file, text] of Object.entries(goFiles)) {
      assert.deepEqual(readFileSync(join(editor, file)), Buffer.from(text.replaceAll('routeBefore', 'routeAfter')));
      assert.deepEqual(readFileSync(join(real, file)), Buffer.from(text));
    }
    console.log('Native gopls applied the branch rename to both Go files without changing Main.');
  }
  assert.equal(readFileSync(join(named, 'native-service.txt'), 'utf8'), 'Named');
  const coordinator = accepted.find(item => item.assignment === 'RouteFixture:North')!;
  assert.match(coordinator.name, /^[A-Za-z][A-Za-z0-9]{0,31}$/);
  assert.equal(coordinator.member, coordinator.name);
  assert.equal(accepted.find(item => item.name === 'Temporary')?.member, `${coordinator.member}.TemporaryExpert`);
  assert.equal(accepted.find(item => item.name === 'Named')?.assignment, 'RouteFixture:Named');
  assert(!accepted.some(item => item.name === 'Denied'));
  const scout = views.get('BuiltIn')!.tools;
  assert(scout.includes('read') && !scout.includes('write') && !scout.includes('eval') && !scout.includes('bash'));
  assert(responses.get('BuiltIn')?.some(reply => reply.includes('BuiltIn')));
  for (const name of ['Temporary', 'Named']) {
    const tools = views.get(name)!.tools;
    assert(tools.includes('read') && tools.includes('write') && tools.includes('eval'));
    assert.deepEqual([...tools].sort(), [...views.get('Temporary')!.tools].sort());
    assert(responses.get(name)?.some(reply => reply.includes(name)));
  }
  console.log('Native task routed four coordinators and four experts; Main stayed in the real cwd and expert tools matched.');
} catch (error) {
  console.error(error);
  throw error;
} finally {
  server.stop(true);
  release();
  await disposeAllVmContexts();
  await session.dispose();
  if (lsp) await shutdownLsp();
}
// OMP's process-wide integration timers remain available to an embedding CLI.
process.exit(0);
