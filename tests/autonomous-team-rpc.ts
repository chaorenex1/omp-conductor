import { strict as assert } from 'node:assert';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { json, type Json } from './p0-driver.ts';
import { InstalledFixture, LiveEvidence } from './autonomous-team-evidence.ts';

// Drives only user input and shutdown; tool selection and execution stay in OMP.
export type UserCommand = (message: `/feedback ${string}` | '/reconcile' | '/reconcile status') => Promise<void>;
export async function liveRpc(f: Pick<InstalledFixture, 'args' | 'cwd' | 'env' | 'beforeLaunch'>, e: LiveEvidence, prompt: string, options: {
  deadline: number; signal?: AbortSignal; onStart?: (steer: (message: string) => void, command: UserCommand) => void;
}) {
  options.signal?.throwIfAborted();
  const measureBoard = f.env.CONDUCTOR_TEAM_METRICS_OUT === e.dir;
  const args = [...f.args(), '--mode', 'rpc'];
  f.beforeLaunch?.(prompt);
  const start = performance.now();
  const proc = Bun.spawn(args, { cwd: f.cwd, env: f.env, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
  const spawnMs = performance.now() - start;
  const stderr = new Response(proc.stderr).text();
  let ready = false, done = false, sessionSettled = false, settled = false, steered = false, timedOut = false, commandSequence = 0;
  const commands = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
  const send = (frame: Json) => { proc.stdin.write(JSON.stringify(frame) + '\n'); proc.stdin.flush(); };
  const close = () => {
    if (!settled && done && sessionSettled && !commands.size) {
      settled = true;
      proc.stdin.end();
    }
  };
  const command: UserCommand = message => {
    assert(ready && !settled, 'Operator command was not delivered during the live session');
    const id = `user-command-${++commandSequence}`;
    const pending = Promise.withResolvers<void>();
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
    e.note('rpc-spawn', { pid: proc.pid, spawnMs });
    for await (const row of lines(proc.stdout)) {
      if (!row.trimStart().startsWith('{')) continue;
      const start = measureBoard ? performance.now() : 0;
      const frame = json(row);
      const parseMs = measureBoard ? performance.now() - start : null;
      if (parseMs !== null && (frame.toolName === 'board' || frame.toolName === 'board_query') &&
        typeof frame.toolCallId === 'string' && (frame.type === 'tool_execution_start' || frame.type === 'tool_execution_end')) {
        e.note('rpc-board-wire', { frame: frame.type, tool: frame.toolName, id: frame.toolCallId, wireBytes: Buffer.byteLength(row), parseMs });
      }
      if (['ready', 'tool_execution_start', 'tool_execution_end', 'prompt_result', 'session_settled', 'extension_ui_request'].includes(String(frame.type)) ||
          frame.id === 'user-change' || commands.has(String(frame.id))) e.note('rpc-frame', { frame });
      if (frame.type === 'ready') {
        assert(!ready);
        ready = true;
        options.onStart?.(steer, command);
        e.note('user-goal', { prompt });
        send({ id: 'initial-goal', type: 'prompt', message: prompt });
      }
      if (frame.type === 'extension_ui_request') send({ type: 'extension_ui_response', id: frame.id, cancelled: true });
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
        if (confirmed) operator.resolve();
        else operator.reject(Error('Native RPC did not confirm local execution of the operator command'));
        close();
        continue;
      }
      if (frame.type === 'prompt_result' && frame.id === 'initial-goal') {
        assert.equal(frame.status, 'completed', JSON.stringify(frame));
        assert.equal(frame.agentInvoked, true);
        done = true;
        sessionSettled = frame.sessionSettled === true;
        close();
      }
      if (frame.type === 'session_settled' && done) {
        sessionSettled = true;
        close();
      }
    }
    options.signal?.throwIfAborted();
    assert(!timedOut, 'Installed RPC launcher exceeded the configured deadline');
    assert.equal(await proc.exited, 0, 'Installed RPC launcher exited unsuccessfully');
    assert(ready && done && settled, 'No completed installed Main turn with a settled session');
  } finally {
    for (const pending of commands.values()) pending.reject(Error('RPC exited before completing the operator command'));
    options.signal?.removeEventListener('abort', abort);
    clearTimeout(timer);
    if (proc.exitCode === null) proc.kill();
    const exit = await proc.exited;
    const errors = await stderr;
    e.note('rpc-exit', { pid: proc.pid, exit, signal: proc.signalCode, timedOut, wallMs: performance.now() - start });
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
