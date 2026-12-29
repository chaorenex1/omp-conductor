import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LiveEvidence } from './autonomous-team-evidence.ts';
import { liveRpc } from './autonomous-team-rpc.ts';

// Replay only the pinned RPC wire contract here. Installed live acceptance still needs
// the genuine command acknowledgement, board change, and coordinator observation.
const host = `
import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';
const send = frame => console.log(JSON.stringify(frame));
const ack = (id, agentInvoked) => send({ type: 'response', id, command: 'prompt', success: true, data: { agentInvoked } });
const done = () => send({ type: 'prompt_result', id: 'initial-goal', status: 'completed', agentInvoked: true, sessionSettled: true });
send({ type: 'ready' });
let step = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  if (frame.type === 'extension_ui_response') continue;
  assert.equal(frame.type, 'prompt');
  if (step++ === 0) {
    assert.equal(frame.id, 'initial-goal');
    ack(frame.id, true);
  } else if (step === 2) {
    assert.equal(frame.message, '/feedback team-a pause Hold now.');
    send({ type: 'extension_ui_request', id: 'toast-1', method: 'notify', message: 'Feedback #1 recorded.' });
    ack('unrelated-command', false);
    if (process.env.RPC_REJECT_LOCAL === '1') { ack(frame.id, true); done(); }
    else ack(frame.id, false);
  } else {
    assert.equal(frame.message, '/feedback team-a resume Continue now.');
    done();
    send({ type: 'session_settled' });
    ack(frame.id, false);
  }
}
assert.equal(step, process.env.RPC_REJECT_LOCAL === '1' ? 2 : 3);
`;

for (const rejects of [false, true]) test(rejects
  ? 'an RPC response that invokes an agent does not acknowledge the operator command'
  : 'correlated local RPC responses unblock both operator commands without prompt_result', async () => {
  const root = mkdtempSync(join(tmpdir(), 'conductor-rpc-contract-'));
  try {
    const e = new LiveEvidence(root, 'operator-ack');
    const acknowledged: string[] = [];
    const fixture = { args: () => [process.execPath, '--eval', host, '--'], cwd: root, env: { RPC_REJECT_LOCAL: rejects ? '1' : '0' } };
    const control = Promise.withResolvers<void>();
    const rpc = liveRpc(fixture, e, 'Wait for real user input.', {
      deadline: 3_000,
      onStart(_, command) {
        void Promise.resolve().then(async () => {
          await command('/feedback team-a pause Hold now.');
          acknowledged.push('pause');
          await command('/feedback team-a resume Continue now.');
          acknowledged.push('resume');
        }).then(control.resolve, control.reject);
      },
    });
    const [runner, operator] = await Promise.allSettled([rpc, control.promise]);
    expect(runner).toEqual({ status: 'fulfilled', value: undefined });
    const spawned = e.trace.find(row => row.event === 'rpc-spawn');
    expect(spawned?.pid).toBeGreaterThan(0);
    expect(e.trace.find(row => row.event === 'rpc-exit')).toMatchObject({ pid: spawned?.pid, exit: 0, timedOut: false });
    if (rejects) {
      expect(operator).toMatchObject({ status: 'rejected', reason: { message: 'Native RPC did not confirm local execution of the operator command' } });
      expect(acknowledged).toEqual([]);
    } else {
      expect(operator).toEqual({ status: 'fulfilled', value: undefined });
      expect(acknowledged).toEqual(['pause', 'resume']);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('RPC ready time is paired to its own launch rather than the driver clock', async () => {
  const root = mkdtempSync(join(tmpdir(), 'conductor-rpc-timing-'));
  try {
    const source = `
import { createInterface } from 'node:readline';
console.log(JSON.stringify({ type: 'ready' }));
for await (const line of createInterface({ input: process.stdin })) {
  const { id } = JSON.parse(line);
  console.log(JSON.stringify({ type: 'prompt_result', id, status: 'completed', agentInvoked: true, sessionSettled: true }));
}
`;
    const evidence = new LiveEvidence(root, 'paired-startup');
    const fixture = { args: () => [process.execPath, '--eval', source, '--'], cwd: root, env: {} };
    for (const prompt of ['First launch', 'Restart']) await liveRpc(fixture, evidence, prompt, { deadline: 3_000 });
    const starts = evidence.trace.filter(row => row.event === 'rpc-spawn');
    const waits = evidence.trace.filter(row => row.event === 'fixture-wait' && row.label === 'launcher startup to RPC ready');
    const exits = evidence.trace.filter(row => row.event === 'rpc-exit');
    expect(starts).toHaveLength(2);
    expect(waits).toHaveLength(2);
    expect(exits).toHaveLength(2);
    for (const [index, launch] of starts.entries()) {
      const ready = waits[index]!, exit = exits[index]!;
      expect(ready.pid).toBe(launch.pid);
      expect(exit.pid).toBe(launch.pid);
      expect(ready.elapsedMs).toBe(Number(ready.readyAtMs) - Number(launch.startedAtMs));
      expect(Number(ready.elapsedMs)).toBeLessThanOrEqual(Number(exit.wallMs));
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('workspace cleanup confirmations are tied to the exact dialog and the local prompt does not invoke a model', async () => {
  const root = mkdtempSync(join(tmpdir(), 'conductor-cleanup-wire-'));
  try {
    const evidence = new LiveEvidence(root, 'cleanup-local');
    const source = `
import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';
const read = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const send = frame => console.log(JSON.stringify(frame));
send({ type: 'ready' });
const prompt = JSON.parse((await read.next()).value);
assert.equal(prompt.message, '/workspace clean team-a');
send({ type: 'extension_ui_request', id: 'notice', method: 'notify', message: 'team-a will be cleaned' });
send({ type: 'extension_ui_request', id: 'clean', method: 'confirm', title: 'Clean selected workspaces?', message: 'team-a' });
assert.deepEqual(JSON.parse((await read.next()).value), { type: 'extension_ui_response', id: 'clean', confirmed: true });
send({ type: 'extension_ui_request', id: 'discard', method: 'confirm', title: 'Discard undelivered workspace data?', message: 'team-a' });
assert.deepEqual(JSON.parse((await read.next()).value), { type: 'extension_ui_response', id: 'discard', cancelled: true });
send({ type: 'response', id: prompt.id, command: 'prompt', success: true, data: { agentInvoked: false } });
assert.equal((await read.next()).done, true);
`;
    const confirmations: string[] = [];
    await liveRpc({ args: () => [process.execPath, '--eval', source, '--'], cwd: root, env: {} }, evidence, '/workspace clean team-a', {
      local: true, deadline: 3_000, confirm(title, scope) {
        expect(scope).toBe('team-a');
        confirmations.push(title);
        return title === 'Clean selected workspaces?' ? true : undefined;
      },
    });
    expect(confirmations).toEqual(['Clean selected workspaces?', 'Discard undelivered workspace data?']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
