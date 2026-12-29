import { strict as assert } from 'node:assert';
import { json, type Json } from './p0-driver.ts';
import { assertInstructions, InstalledFixture, LiveEvidence, modelConfig, stoppedBoard, wireText, type WireRequest } from './autonomous-team-evidence.ts';
import { ModelToolHistory, type IssuedTool, type ModelAction } from './autonomous-team-model-history.ts';
import { liveRpc, type UserCommand } from './autonomous-team-rpc.ts';
import { object } from './p1-live-driver.ts';
import { setPeers } from './autonomous-team-peers.ts';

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
  if (role !== 'Expert') return { role, id: role, systems, tools, firstUser: taskText };
  // The team member is independent of whether the role can use native IRC.
  const member = /^Current team expert: ([^\r\n]+)\.$/m.exec(systems.join('\n'))?.[1];
  assert(member && taskText, 'Provider request lacks the current team expert identity or native task text');
  assert.doesNotMatch(taskText, /(?:^|\n)\s*\{"ticket":/, 'Conductor injected an obsolete work order');
  return { role, id: member, systems, tools, firstUser: taskText };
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
      assertInstructions(f, role, identified.systems);
      if (role === 'Main') assert(!identified.tools.includes('team_todo'), 'Main received the team plan mutation interface');
      else assert(identified.tools.includes('team_todo') && !identified.tools.includes('todo'), `${role} should get project planning, not native todo`);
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

// The model chooses its own participants, messages, plan steps and handoffs.
export async function realPeerModel(f: InstalledFixture, e: LiveEvidence, route: ModelRoute) {
  setPeers(f, true);
  const before = f.gitState('before-model-peer-coordination');
  const goal = `Establish an unambiguous time-unit contract for a future API and its front-end caller without editing or committing.
The API owner must decide which time unit to promise, using the request field in src/x.txt as its fixture input. A separate front-end owner
must establish how the caller interprets the response field in that same fixture. Produce one agreed unit and a small independently checked
conversion example in the two resulting reports. If either role discovers extra verification work, keep it with the person who does it.`;
  const incoming: { actor: string; text: string }[] = [];
  const { conversations, globalCalls } = await captureModel(f, e, route, goal, {
    onRequest({ role, actor, payload }) {
      if (role !== 'Expert') return;
      const text = payload.messages.filter(message => message.role === 'user').map(wireText).join('\n');
      incoming.push({ actor, text });
    },
  });
  const experts = [...conversations.values()].filter(actor => actor.role === 'Expert');
  assert(experts.length >= 2);
  const notes = globalCalls.flatMap(row => {
    const { action } = row;
    if (row.role !== 'Expert' || !action.succeeded) return [];
    const text = action.name === 'write' && String(action.args?.path).startsWith('agent://') ? action.args?.content : undefined;
    if (typeof text !== 'string' || !text.trim()) return [];
    const other = incoming.find(item => item.actor !== row.id && item.text.includes(text.trim()));
    return other ? [{ from: row.id, to: other.actor, call: action.callId }] : [];
  });
  assert(notes.some(note => notes.some(reply => reply.from === note.to && reply.to === note.from)),
    'No actual two-way expert conversation was observed in the recipients’ model inputs');
  const peers = new Set(notes.map(note => note.from));
  const saved = stoppedBoard(f, 'peer-model-read-only-reopen');
  for (const actor of peers) {
    const attempt = saved.executions.flatMap(entry => entry.attempts).find(entry => entry.member === actor);
    assert(attempt && globalCalls.some(({ id, action }) => id === actor && action.name === 'team_todo' && action.succeeded &&
      object(action.receipt?.plan).attemptId === attempt.attemptId), `No own plan for ${actor}`);
    assert(globalCalls.some(({ id, action }) => id === actor && action.name === 'handoff' && action.succeeded &&
      action.args?.outcome === 'submit' && action.receipt?.attemptId === attempt.attemptId), `No final handoff for ${actor}`);
  }
  assert.deepEqual(f.gitState('after-model-peer-coordination'), before);
  e.note('peer-model-observations', { notes, experts: [...peers],
    review: 'Use the captured actual model inputs and responses to distinguish consultation from taking on extra work and judge the agreed unit and example.' });
}