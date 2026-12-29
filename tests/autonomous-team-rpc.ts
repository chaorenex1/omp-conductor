import { strict as assert } from 'node:assert';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { json, type Json } from './p0-driver.ts';
import { InstalledFixture, LiveEvidence } from './autonomous-team-evidence.ts';

// Drives only user input and shutdown; tool selection and execution stay in OMP.
export type UserCommand = (message: string) => Promise<void>;
export async function liveRpc(f: Pick<InstalledFixture, 'args' | 'cwd' | 'env' | 'beforeLaunch'>, e: LiveEvidence, prompt: string, options: {
  deadline: number; signal?: AbortSignal; onStart?: (steer: (message: string) => void, command: UserCommand) => void;
  confirm?: (title: string, message: string) => boolean | undefined;
  local?: boolean;
}) {
  options.signal?.throwIfAborted();
  const measureBoard = f.env.CONDUCTOR_TEAM_METRICS_OUT === e.dir;
  const args = [...f.args(), '--mode', 'rpc'];
  f.beforeLaunch?.(prompt);
  const startedAtMs = performance.now();
  const proc = Bun.spawn(args, { cwd: f.cwd, env: f.env, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
  const spawnMs = performance.now() - startedAtMs;
  const stderr = new Response(proc.stderr).text();
  let ready = false, done = false, sessionSettled = false, settled = false, steered = false, timedOut = false, commandSequence = 0;
  let promptFailure: string | undefined;
  const commands = new Map<string, PromiseWithResolvers<void> & { started: number; label: string }>();
  const send = (frame: Json) => { proc.stdin.write(JSON.stringify(frame) + '\n'); proc.stdin.flush(); };
  const close = () => {
    if (!settled && done && (promptFailure || sessionSettled && !commands.size)) {
      settled = true;
      proc.stdin.end();
    }
  };
  const command: UserCommand = message => {
    assert(ready && !settled, 'Operator command was not delivered during the live session');
    const id = `user-command-${++commandSequence}`;
    const pending = { ...Promise.withResolvers<void>(), started: performance.now(), label: message.split(' ', 1)[0]! };
    commands.set(id, pending);
    e.note('rpc-user-command', { id, message });
    send({ id, type: 'prompt', message });
    return pending.promise;
  };
  const steer = (message: string) => {
    assert(ready && !settled && !steered, 'User change was not delivered during an active session');
    steered = true;
    e.note('user-steering', { message });
    send({ id: 'user-change', type: 'steer', message });
  };
  const abort = () => proc.kill();
  options.signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => { timedOut = true; proc.kill(); }, options.deadline);
  try {
    e.note('rpc-spawn', { pid: proc.pid, spawnMs, startedAtMs });
    for await (const row of lines(proc.stdout)) {
      if (!row.trimStart().startsWith('{')) continue;
      const parseStartedAt = measureBoard ? performance.now() : 0;
      const frame = json(row);
      const parseMs = measureBoard ? performance.now() - parseStartedAt : null;
      if (parseMs !== null && (frame.toolName === 'board' || frame.toolName === 'board_query') &&
        typeof frame.toolCallId === 'string' && (frame.type === 'tool_execution_start' || frame.type === 'tool_execution_end')) {
        e.note('rpc-board-wire', { frame: frame.type, tool: frame.toolName, id: frame.toolCallId, wireBytes: Buffer.byteLength(row), parseMs });
      }
      if (['ready', 'tool_execution_start', 'tool_execution_end', 'prompt_result', 'session_settled', 'extension_ui_request'].includes(String(frame.type)) ||
          frame.id === 'user-change' || commands.has(String(frame.id))) e.note('rpc-frame', { frame });
      if (frame.type === 'ready') {
        assert(!ready);
        ready = true;
        const readyAtMs = performance.now();
        e.note('fixture-wait', { label: 'launcher startup to RPC ready', pid: proc.pid, readyAtMs, elapsedMs: readyAtMs - startedAtMs });
        options.onStart?.(steer, command);
        e.note('user-goal', { prompt });
        send({ id: 'initial-goal', type: 'prompt', message: prompt });
      }
      if (frame.type === 'extension_ui_request' && !['notify', 'setStatus', 'setWidget', 'setTitle', 'cancel'].includes(String(frame.method))) {
        const confirmed = frame.method === 'confirm' && typeof frame.title === 'string' && typeof frame.message === 'string'
          ? options.confirm?.(frame.title, frame.message) : undefined;
        send({ type: 'extension_ui_response', id: frame.id, ...(confirmed === undefined ? { cancelled: true } : { confirmed }) });
      }
      if (frame.type === 'response' && frame.id === 'user-change') assert.equal(frame.success, true, 'Host rejected the user change');
      const operator = commands.get(String(frame.id));
      if (operator && (frame.type === 'response' || frame.type === 'prompt_result')) {
        let confirmed: boolean;
        if (frame.type === 'response') {
          const invoked = frame.data && typeof frame.data === 'object' ? Reflect.get(frame.data, 'agentInvoked') : undefined;
          // Slash handlers may acknowledge acceptance first and send the local completion separately.
          if (frame.command === 'prompt' && frame.success === true && invoked === undefined) continue;
          confirmed = frame.command === 'prompt' && frame.success === true && invoked === false;
        } else {
          confirmed = frame.status === 'completed' && frame.agentInvoked === false;
        }
        commands.delete(String(frame.id));
        e.note('fixture-wait', { label: `operator ${operator.label}`, elapsedMs: performance.now() - operator.started });
        if (confirmed) operator.resolve();
        else operator.reject(Error('Native RPC did not confirm local execution of the operator command'));
        close();
        continue;
      }
      if (options.local && frame.type === 'response' && frame.id === 'initial-goal') {
        assert.equal(frame.command, 'prompt');
        assert.equal(frame.success, true, JSON.stringify(frame));
        const invoked = frame.data && typeof frame.data === 'object' ? Reflect.get(frame.data, 'agentInvoked') : undefined;
        if (invoked !== undefined) {
          assert.equal(invoked, false, 'Local command invoked a model');
          done = true;
          sessionSettled = true;
          close();
        }
      }
      if (frame.type === 'prompt_result' && frame.id === 'initial-goal') {
        if (frame.status !== 'completed' || frame.agentInvoked !== !options.local) promptFailure = JSON.stringify(frame);
        done = true;
        sessionSettled = options.local === true || frame.sessionSettled === true;
        close();
      }
      if (frame.type === 'session_settled' && done) {
        sessionSettled = true;
        close();
      }
    }
    options.signal?.throwIfAborted();
    assert(!timedOut, 'Installed RPC launcher exceeded the configured deadline');
    const exit = await proc.exited;
    assert(!promptFailure, promptFailure);
    assert.equal(exit, 0, 'Installed RPC launcher exited unsuccessfully');
    assert(ready && done && settled, 'No completed installed Main turn with a settled session');
  } finally {
    for (const pending of commands.values()) pending.reject(Error('RPC exited before completing the operator command'));
    options.signal?.removeEventListener('abort', abort);
    clearTimeout(timer);
    if (proc.exitCode === null) proc.kill();
    const exit = await proc.exited;
    const errors = await stderr;
    e.note('rpc-exit', { pid: proc.pid, exit, signal: proc.signalCode, timedOut, wallMs: performance.now() - startedAtMs });
    if (errors) appendFileSync(join(e.dir, 'stderr.txt'), e.cleanValue(errors) as string);
  }
}

// Native output-schema delivery is a print-mode contract, not an RPC feature.
export async function livePrint(f: InstalledFixture, e: LiveEvidence, prompt: string) {
  const args = [...f.args(), '--print', ...(f.plain ? ['--wait-async'] : []), prompt];
  f.beforeLaunch?.(prompt);
  const start = performance.now();
  const proc = Bun.spawn(args, {
    cwd: f.cwd, env: f.env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
  });
  const spawnMs = performance.now() - start;
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; proc.kill(); }, 90_000);
  try {
    e.note('print-spawn', { pid: proc.pid, spawnMs });
    const [exit, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    e.note('native-print-result', { exit, signal: proc.signalCode, timedOut, stdout, stderr });
    assert(!timedOut, 'Installed print launcher exceeded its deadline');
    assert.equal(exit, 0, e.cleanValue(stderr) as string);
    return stdout.trim();
  } finally {
    clearTimeout(timer);
    if (proc.exitCode === null) proc.kill();
    const exit = await proc.exited;
    e.note('print-exit', { pid: proc.pid, exit, signal: proc.signalCode, timedOut, wallMs: performance.now() - start });
  }
}

async function* lines(stream: ReadableStream<Uint8Array>) {
  let pending = '';
  const decoder = new TextDecoder();
  for await (const chunk of stream) {
    const rows = (pending + decoder.decode(chunk, { stream: true })).split('\n');
    pending = rows.pop()!;
    yield* rows;
  }
  pending += decoder.decode();
  if (pending) yield pending;
}
