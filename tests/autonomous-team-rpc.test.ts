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
    assert.equal(frame.message, '/feedback pause Hold now.');
    send({ type: 'extension_ui_request', id: 'toast-1', method: 'notify', message: 'Feedback #1 recorded.' });
    ack('unrelated-command', false);
    if (process.env.RPC_REJECT_LOCAL === '1') { ack(frame.id, true); done(); }
    else ack(frame.id, false);
  } else {
    assert.equal(frame.message, '/feedback resume Continue now.');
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
    const e = new LiveEvidence(root, 'operator-ack', 'local');
    const acknowledged: string[] = [];
    const fixture = { args: () => [process.execPath, '--eval', host, '--'], cwd: root, env: { RPC_REJECT_LOCAL: rejects ? '1' : '0' } };
    const control = Promise.withResolvers<void>();
    const rpc = liveRpc(fixture, e, 'Wait for real user input.', {
      deadline: 3_000,
      onStart(_, command) {
        void Promise.resolve().then(async () => {
          await command('/feedback pause Hold now.');
          acknowledged.push('pause');
          await command('/feedback resume Continue now.');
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
