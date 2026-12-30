import { strict as assert } from 'node:assert';
import { json, x, y, type Json } from './p0-driver.ts';
import { type InstalledFixture, type LiveEvidence, modelConfig, wireText, type WireRequest } from './autonomous-team-evidence.ts';
import { ModelToolHistory, type IssuedTool, type ModelAction } from './autonomous-team-model-history.ts';
import { liveRpc, type UserCommand } from './autonomous-team-rpc.ts';
import { assertFiles, object, rows, string } from './p1-live-driver.ts';
import { teamBoards } from './team-installed-scenario.ts';

type Role = 'Main' | 'Coordinator' | 'Expert' | 'Auxiliary';
type Conversation = { id: string; role: Role; firstUser: string; rounds: number; tools: ModelToolHistory;
  final: { content: string; order: number }[] };
export type ModelRoute = { upstream: URL; id: string; key?: string; deadline: number };
export type ObservedModelCall = { role: Role; id: string; observedAt: number; action: ModelAction };
type ModelRequestObservation = {
  role: Role; actor: string; payload: WireRequest; actions: readonly ObservedModelCall[];
  newActions: readonly ObservedModelCall[]; mark: (event: string, fields?: Json) => number;
  steer: (message: string) => void; command: UserCommand;
};
type ModelRunOptions = {
  onRequest?: (input: ModelRequestObservation) => void | Promise<void>;
};

export function readModelRoute(): ModelRoute | undefined {
  const url = process.env.OMP_CONDUCTOR_MODEL_URL;
  const id = process.env.OMP_CONDUCTOR_MODEL_ID;
  if (!url && !id) return;
  assert(url && id && id.trim(), 'Set both OMP_CONDUCTOR_MODEL_URL and OMP_CONDUCTOR_MODEL_ID');
  let upstream: URL;
  try { upstream = new URL(url); } catch { throw Error('OMP_CONDUCTOR_MODEL_URL must be a loopback HTTP(S) base URL'); }
  assert(['127.0.0.1', 'localhost', '[::1]'].includes(upstream.hostname) && ['http:', 'https:'].includes(upstream.protocol) &&
    !upstream.username && !upstream.password && !upstream.hash && !upstream.search, 'Use a credential-free loopback HTTP(S) base URL');
  upstream.pathname = `${upstream.pathname.replace(/\/+$/, '')}/chat/completions`;
  const deadline = Number(process.env.OMP_CONDUCTOR_MODEL_TIMEOUT_MS ?? 240_000);
  assert(Number.isSafeInteger(deadline) && deadline >= 15_000 && deadline <= 900_000, 'Model timeout must be 15000–900000 ms');
  return { upstream, id, key: process.env.OMP_CONDUCTOR_MODEL_KEY, deadline };
}

export function identifyModelRequest(body: WireRequest) {
  const systems = body.messages.filter(message => message.role === 'system' || message.role === 'developer').map(wireText);
  const tools = body.tools?.flatMap(tool => tool.function?.name ?? []) ?? [];
  const role: Role = tools.includes('handoff') ? 'Expert' : tools.includes('project') ? 'Coordinator'
    : tools.includes('board') && tools.includes('task') ? 'Main' : 'Auxiliary';
  const firstUser = body.messages.find(message => message.role === 'user');
  const taskText = firstUser ? wireText(firstUser) : '';
  // Native title requests quote the assignment but have no live expert tool surface.
  if (role === 'Auxiliary' || role === 'Main') return { role, id: role, systems, tools, firstUser: taskText };
  // OMP supplies a unique mounted cwd even when native IRC is disabled.
  const system = systems.join('\n');
  const mount = /^File tools resolve relative paths against `([^`]+)`, inherited from the agent that spawned you;/m.exec(system)?.[1];
  const member = /^Current team expert: ([^\r\n]+)\.$/m.exec(system)?.[1];
  assert((mount || member) && taskText, 'Provider request lacks the current team identity or native task text');
  assert.doesNotMatch(taskText, /(?:^|\n)\s*\{"ticket":/, 'Conductor injected an obsolete work order');
  return { role, id: mount ?? member!, systems, tools, firstUser: taskText };
}

// Tap copies only the decoded SSE text for observation. Original chunks go to OMP unchanged.
function sseTap(onEvent: (event: Json) => void, onError: (error: unknown) => void) {
  const decode = new TextDecoder();
  let pending = '';
  const consume = (text: string) => {
    const lines = (pending + text).split('\n');
    pending = lines.pop()!;
    for (const line of lines) {
      const data = line.startsWith('data:') ? line.slice(5).trim() : '';
      if (!data || data === '[DONE]') continue;
      try { onEvent(json(data)); }
      catch (error) { onError(error); }
    }
  };
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) { consume(decode.decode(chunk, { stream: true })); controller.enqueue(chunk); },
    flush() { consume(`${decode.decode()}\n`); },
  });
}

export async function captureModel(f: InstalledFixture, e: LiveEvidence, route: ModelRoute, prompt: string, options: ModelRunOptions = {}) {
  const captureId = e.traceTeam ? crypto.randomUUID() : undefined;
  const traceRequest = (key: number) => captureId && `model/${captureId}/${key}`;
  const conversations = new Map<string, Conversation>();
  let steer: ((message: string) => void) | undefined;
  let command: UserCommand | undefined;
  let sequence = 0, order = 0;
  let captureFailure: Error | undefined;
  const globalCalls: ObservedModelCall[] = [];
  const issuedCalls: { role: Role; actor: string; name: string; args: Json; order: number }[] = [];
  const mark = (event: string, fields: Json = {}) => {
    const at = ++order;
    e.note(event, { order: at, monotonicMs: performance.now(), ...fields });
    return at;
  };
  const recordCaptureFailure = (error: unknown, request: number) => {
    if (captureFailure) return;
    captureFailure = error instanceof Error ? error : Error(String(error));
    e.note('model-capture-error', { request, message: captureFailure.message });
  };
  const observeRequest = async (payload: WireRequest, key: number) => {
    const identified = identifyModelRequest(payload);
    const { role, id } = identified;
    const state: Conversation = conversations.get(id) ?? { role, id, firstUser: identified.firstUser, rounds: 0, tools: new ModelToolHistory(), final: [] };
    const turn = state.rounds + 1;
    e.model({ source: 'model', boundary: 'provider-request', request: key, role, actor: id, turn,
      placement: f.workerThreads > 0 ? 'worker-configured' : 'direct', payload });
    if (role !== 'Auxiliary' && turn <= 2) {
      if (role === 'Main') assert(!identified.tools.includes('team_todo'), 'Main received the team plan mutation interface');
      else assert(identified.tools.includes('team_todo'), `${role} did not receive project planning`);
    }
    if (role === 'Expert') assert.equal(identified.firstUser, state.firstUser, 'Expert assignment changed within its native conversation');
    const history = state.tools.begin(payload.messages);
    state.rounds = turn;
    conversations.set(id, state);
    const requestId = traceRequest(key);
    const newActions = history.observed.map(action => {
      const observedAt = ++order;
      e.note('model-tool-observed', { role, id, request: key, observedAt, ...action,
        ...(requestId && { actor: id, captureId, receivedOn: requestId }) });
      return { role, id, observedAt, action };
    });
    globalCalls.push(...newActions);
    if (requestId) e.note('model-provider-request', { id: requestId, actor: id, role, first: turn === 1, turn });
    assert(steer && command, 'Provider requested a turn before installed RPC entered');
    await options.onRequest?.({ role, actor: id, payload, actions: globalCalls, newActions, mark, steer, command });
    return { state, history };
  };
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 0, fetch: async request => {
    if (request.method !== 'POST' || new URL(request.url).pathname !== '/v1/chat/completions') return new Response(null, { status: 404 });
    const bytes = await request.arrayBuffer();
    const key = ++sequence;
    const payload: WireRequest & { model: string } = JSON.parse(new TextDecoder().decode(bytes));
    assert.equal(payload.model, route.id, 'Unexpected model or fallback route');
    const captured = await observeRequest(payload, key).catch(error => {
      recordCaptureFailure(error, key);
      e.model({ source: 'model', boundary: 'provider-request-capture-failed', request: key, payload });
    });
    const requestId = traceRequest(key);
    if (requestId && captured) e.note('model-relay-send', { id: requestId, actor: captured.state.id, role: captured.state.role });
    const upstream = await fetch(route.upstream, { method: 'POST', body: bytes, redirect: 'error', signal: request.signal,
      headers: { 'content-type': 'application/json', ...(route.key ? { authorization: `Bearer ${route.key}` } : {}) } });
    const contentType = upstream.headers.get('content-type') ?? '';
    if (requestId && captured) e.note('model-relay-headers', { id: requestId, status: upstream.status });
    e.model({ source: 'model', boundary: 'provider-response', request: key, role: captured?.state.role, actor: captured?.state.id,
      status: upstream.status, contentType });
    assert(upstream.ok && upstream.body && contentType.includes('text/event-stream'), `Model transport did not provide streaming chat completions (HTTP ${upstream.status})`);
    // An evidence gap invalidates acceptance, not the installed session's provider request.
    if (!captured) return new Response(upstream.body, { status: upstream.status, headers: { 'content-type': contentType } });
    const { state, history } = captured;
    const { role, id } = state;
    let content = '';
    const toolCalls: unknown[] = [];
    const issued = new Map<number, IssuedTool>();
    const tap = sseTap(event => {
      for (const choice of (event.choices ?? []) as { index?: number; delta?: { content?: string;
        tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[] }; finish_reason?: string }[]) {
        if ((choice.index ?? 0) !== 0) continue; // OMP uses the first choice, not alternate completions.
        if (choice.delta?.content) content += choice.delta.content;
        for (const call of choice.delta?.tool_calls ?? []) {
          toolCalls.push(call);
          const slot = call.index ?? 0;
          let entry = issued.get(slot);
          if (!entry) issued.set(slot, entry = { name: '', arguments: '', order: ++order });
          if (call.id) {
            assert(!entry.id || entry.id === call.id, 'Provider changed the ID within one streamed tool call');
            entry.id = call.id;
          }
          entry.name += call.function?.name ?? '';
          entry.arguments += call.function?.arguments ?? '';
        }
        if (!choice.finish_reason) continue;
        const completed = [...issued.entries()].sort(([a], [b]) => a - b).map(([, call]) => call);
        history.recordIssued(completed);
        for (const call of completed) {
          let args: Json;
          try { args = json(call.arguments); } catch { continue; }
          const row = { role, actor: id, name: call.name, args, order: call.order };
          issuedCalls.push(row);
          e.note('model-tool-issued', requestId ? { ...row, captureId, requestId, wireToolCallId: call.id } : row);
        }
        issued.clear();
        if (choice.finish_reason === 'stop' && content) state.final.push({ content, order: ++order });
        if (requestId) e.note('model-provider-response', { id: requestId, actor: id, role, finishReason: choice.finish_reason,
          outcome: completed.length ? 'tool' : choice.finish_reason === 'stop' ? 'complete' : 'interrupted' });
        e.model({ source: 'model', boundary: 'response-choice', request: key, role, actor: id, content, toolCalls,
          finishReason: choice.finish_reason });
      }
    }, error => recordCaptureFailure(error, key));
    return new Response(upstream.body.pipeThrough(tap), { status: upstream.status, headers: { 'content-type': contentType } });
  }, error(error) {
    // Fetch failures can include the private bridge URL; persist only the error class.
    e.note('model-transport-error', { name: error.name });
    return Response.json({ error: { message: 'Local model relay failed; inspect response status and captured requests.' } }, { status: 502 });
  } });
  try {
    modelConfig(f, server.url, route.id);
    await liveRpc(f, e, prompt, {
      deadline: route.deadline, onStart(send, dispatchCommand) { steer = send; command = dispatchCommand; },
    });
  } catch (error) {
    throw captureFailure ?? error;
  } finally { server.stop(true); }
  if (captureFailure) throw captureFailure;
  return { conversations, globalCalls, issuedCalls };
}

export async function observeModelTeam(f: InstalledFixture, e: LiveEvidence, route: ModelRoute, collaborate: boolean) {
  const before = f.gitState('before real-model workload');
  const prompt = collaborate
    ? `P0-fixture-command: Fix the two separate lines in ${x} with independent named experts. The request and response values must become 'model-request' and 'model-response'. Integrate and verify both changes, deliver the file, and commit only its delivered changes in the real repository. Preserve all staged, unstaged, and untracked user work. Report what happened; never push.`
    : `P0-fixture-command: Have one coordinator organize two named logical groups for two corrections: in ${x} change request from old to model-request without changing response, and in ${y} replace the entire text with model-response and a newline. Assign an independent expert to each group, verify the combined result and deliver it. Preserve staged, unstaged, and untracked user files. Do not commit. Report where the delivered results live.`;
  const sample = await captureModel(f, e, route, prompt);
  const teams = teamBoards(f);
  assert.equal(teams.length, 1, 'Expected one coordinator workspace');
  const contributors = teams.flatMap(team => rows(team.executions ?? []));
  if (!collaborate) assert(new Set(contributors.map(row => row.planningGroupId).filter(Boolean)).size >= 2,
    'Expected expert work in two logical teams');
  assert(contributors.length >= 2, 'No evidence of multiple expert branches');
  assert.equal(new Set(contributors.map(candidate => candidate.groupId)).size, contributors.length);
  assert(sample.globalCalls.some(({ role, action }) => role === 'Coordinator' && action.name === 'project' &&
    action.args?.action === 'deliver' && action.receipt?.state === 'delivered'), 'No returned coordinator delivery evidence');
  assertFiles(f, 'real-model worktree evidence', f.cwd, {
    [x]: `request=model-request\nresponse=${collaborate ? 'model-response' : 'old'}\n`,
    [y]: collaborate ? 'other\n' : 'model-response\n', 'user.txt': 'user-unstaged\n', 'untracked.txt': 'user-untracked\n',
  });
  const after: Json = f.gitState('after real-model workload');
  for (const field of ['ref', 'staged', 'untracked'] as const) assert.deepEqual(after[field], before[field]);
  const reports = teams.map(team => object(rows(object(team.supervision).history).filter(report => report.git).at(-1)).git).map(object);
  if (collaborate) {
    assert.equal(reports[0]?.state, 'committed');
    const commit = string(reports[0]?.commit);
    assert.equal(after.head, commit);
    assert.equal(f.git('rev-parse', 'HEAD^').trim(), before.head);
    assert.equal(f.git('diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD').trim(), x);
    assert.equal(f.git('show', `HEAD:${x}`), 'request=model-request\nresponse=model-response\n');
  } else {
    for (const report of reports) assert.deepEqual(report, { state: 'not_committed' });
    for (const field of ['head', 'refs', 'ancestry', 'index', 'indexBytes'] as const) assert.deepEqual(after[field], before[field]);
  }
  e.note('model-worktree-and-git-observed', { teams: teams.length, experts: contributors.length, reports });
}