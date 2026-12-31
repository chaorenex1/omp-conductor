import { expect, test } from 'bun:test';
import { IrcBus } from '@oh-my-pi/pi-coding-agent/irc/bus';
import { AgentRegistry } from '@oh-my-pi/pi-coding-agent/registry/agent-registry';
import { INTERRUPTED_TURN_ERROR } from '@oh-my-pi/pi-coding-agent/session/exit-diagnostics';
import type { AgentProgress } from '@oh-my-pi/pi-coding-agent/task/task-details';
import { RuntimeAlerts, sendRuntimeAlert } from '../src/host/runtime-alerts.ts';

const row: AgentProgress = { id: 'SearchTeam.ReadExpert', index: 0, agent: 'task', agentSource: 'bundled', task: 'read',
  status: 'running', resolvedModelIdentity: 'provider/model', durationMs: 500, requests: 1, toolCount: 0,
  tokens: 0, cost: 0, recentOutput: [], recentTools: [] };
const retry = { attempt: 1, maxAttempts: 5, startedAtMs: 500, delayMs: 1000, errorMessage: 'ECONNRESET: private diagnostics' };

test('retry bursts produce a bounded summary, then one terminal failure without forwarding provider content', () => {
  const notices: string[] = [];
  const alerts = new RuntimeAlerts(text => notices.push(text));
  for (let attempt = 1; attempt <= 5; attempt++) {
    const frame = { ...row, requests: attempt, durationMs: attempt * 60_000, retryState: { ...retry, attempt } };
    alerts.progress(frame);
    alerts.progress(frame);
  }
  const failure = { attempt: 5, errorMessage: 'Provider stream stalled while waiting for the next event: private details' };
  alerts.progress({ ...row, retryFailure: failure });
  alerts.finish({ exitCode: 1, retryFailure: failure, durationMs: 310000, requests: 6 });
  expect(notices).toHaveLength(3);
  expect(notices[0]).toMatch(/retry 1\/5: ECONNRESET.*1000ms.*provider\/model.*no text or tools/);
  expect(notices[1]).toMatch(/retry 3\/5.*180000ms.*3 requests/);
  expect(notices[2]).toMatch(/retries exhausted \(5\/5\): stream stalled.*exit 1.*6 requests/);
  expect(notices.join(' ')).not.toContain('private');
});

test('heartbeat frames do not invent activity and recovery resets the alert for a new outage', () => {
  const notices: string[] = [];
  const alerts = new RuntimeAlerts(text => notices.push(text));
  const active = { ...row, recentOutput: ['private content'], toolCount: 2 };
  alerts.progress(active);
  alerts.progress({ ...active, durationMs: 10_500, recentOutput: [...active.recentOutput], retryState: retry });
  alerts.progress({ ...active, durationMs: 11_500, retryState: { ...retry, attempt: 2, errorMessage: 'provider stream stalled' } });
  alerts.progress({ ...active, durationMs: 12_500 });
  alerts.progress({ ...active, durationMs: 14_500, retryState: retry });
  expect(notices).toHaveLength(4);
  expect(notices[0]).toMatch(/2 tools; last text or tool activity 10000ms ago/);
  expect(notices[1]).toContain('stream stalled');
  expect(notices[2]).toContain('recovered after 2 retries');
  expect(notices[3]).toContain('retry 1/5');
  expect(notices.join(' ')).not.toContain('private');
});

test('only unexpected termination notifies the owner, including a failed later wake', () => {
  const notices: string[] = [];
  const monitor = () => new RuntimeAlerts(text => notices.push(text));
  const success = { exitCode: 0, requests: 1, durationMs: 100 };
  const aborted = { ...success, exitCode: 1, aborted: true };
  const run = monitor();
  run.finish(success);
  monitor().finish({ ...aborted, abortReason: 'Cancelled by caller' });
  monitor().finish(aborted, undefined, AbortSignal.abort());
  monitor().finish({ ...aborted, abortReason: 'Subagent runtime limit exceeded' });
  monitor().finish({ ...aborted, abortReason: INTERRUPTED_TURN_ERROR }, undefined, AbortSignal.abort(INTERRUPTED_TURN_ERROR));
  run.wake({ jobId: 'wake-1', state: 'running', text: '', progress: { ...row, retryState: retry } });
  run.wake({ jobId: 'wake-1', state: 'failed', text: 'HTTP 503', progress: { ...row, status: 'failed' } });
  expect(notices).toHaveLength(4);
  expect(notices[0]).toContain('unexpected abort: runtime limit exceeded');
  expect(notices[1]).toContain('OMP turn interrupted');
  expect(notices[2]).toContain('retry 1/5');
  expect(notices[3]).toContain('failed (exit 1): service unavailable');
});

test('native IRC wakes only the direct parent without asking for replies; unavailable delivery falls back locally', async () => {
  const registry = new AgentRegistry();
  const bus = new IrcBus(registry);
  const previous = IrcBus.existing();
  const delivered: string[] = [];
  for (const id of ['Main', 'SearchTeam']) {
    registry.register({ id, displayName: id, kind: id === 'Main' ? 'main' : 'sub', session: null });
    bus.attachReceiver(id, msg => { delivered.push(`${msg.from} -> ${msg.to}: ${msg.body}`); });
  }
  const fallback = () => { delivered.push('local'); };
  IrcBus.installGlobal(bus);
  try {
    await sendRuntimeAlert(row.id, 'SearchTeam', 'retry', true, fallback);
    await sendRuntimeAlert('SearchTeam', 'Main', 'failed', true, fallback);
    await sendRuntimeAlert(row.id, 'SearchTeam', 'disabled', false, fallback);
    await sendRuntimeAlert(row.id, 'unknown', 'unavailable', true, fallback);
    expect(delivered).toEqual(['SearchTeam.ReadExpert -> SearchTeam: retry', 'SearchTeam -> Main: failed', 'local', 'local']);
    expect(bus.unansweredSends(row.id, 0)).toEqual([]);
    expect(bus.unansweredSends('SearchTeam', 0)).toEqual([]);
  } finally {
    if (previous) IrcBus.installGlobal(previous);
    else IrcBus.resetGlobalForTests();
  }
});
