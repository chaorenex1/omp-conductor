import { expect, test } from 'bun:test';
import type { Json } from './p0-driver.ts';
import { longestObservedWait, teamWaitChain } from './team-trace.ts';
import type { TeamSnapshots, TraceRow } from './team-trace-facts.ts';

function recording() {
  const trace: TraceRow[] = [];
  const snapshots: TeamSnapshots = { board: [], files: [], git: [] };
  const note = (tMs: number, event: string, fields: Json = {}) => {
    const row = { ...fields, tMs, event, seq: trace.length + 1 };
    trace.push(row);
    return row.seq;
  };
  return { trace, snapshots, note };
}

test('longest wait measures observed phases rather than enclosing process lifetime', () => {
  expect(longestObservedWait([
    { event: 'rpc-exit', wallMs: 120, label: 'not an attributed wait' },
    { event: 'fixture-wait', label: 'prepare named team', elapsedMs: 24 },
    { event: 'fixture-wait', label: 'drain late writer', elapsedMs: 48 },
    { event: 'fixture-wait', label: 'no observed completion', elapsedMs: Infinity },
    { event: 'fixture-wait', elapsedMs: 100 },
  ])).toEqual({ label: 'drain late writer', elapsedMs: 48 });
});

test('native job ID reuse does not give a cancelled preparation the new attempt or its entry', () => {
  const { trace, snapshots, note } = recording();
  const task = { actor: 'Coordinator', name: 'task', args: { tasks: [{ name: 'Expert', task: 'P0Actor_Expert: work' }] } };
  note(0, 'rpc-spawn', { pid: 21 });
  note(1, 'tool-issued', { ...task, id: 'old-call' });
  note(2, 'tool-result', { ...task, id: 'old-call', text: '`Expert` (job `native-1`)' });
  note(3, 'rpc-exit', { pid: 21, exit: 0 });
  note(4, 'rpc-spawn', { pid: 22 });
  note(5, 'tool-issued', { ...task, id: 'new-call' });
  const entry = note(6, 'scripted-model-request', { id: 'read-call', actor: 'Expert', first: true });
  const acceptance = note(7, 'tool-result', { ...task, id: 'new-call', text: '`Expert` (job `native-1`)' });
  note(8, 'tool-issued', { id: 'read-call', actor: 'Expert', name: 'read', args: { path: 'src/x.txt' } });
  note(9, 'tool-result', { id: 'read-call', actor: 'Expert', name: 'read', args: { path: 'src/x.txt' }, text: 'contents' });
  note(10, 'tool-issued', { id: 'deliver', actor: 'Expert', name: 'handoff', args: { opKey: 'submit', outcome: 'submit', kind: 'files' } });
  const reply = { state: 'succeeded', outcome: 'submit', attemptId: 'attempt-2', opKey: 'submit', kind: 'files',
    disposition: 'merged', push: { state: 'merged', head: 'main-2', paths: ['src/x.txt'] } };
  note(11, 'tool-result', { id: 'deliver', actor: 'Expert', name: 'handoff', text: JSON.stringify(reply) });
  const group = { groupId: 'group-1', kind: 'branch', cwd: '/mount/group-1', head: 'private-2', mountGeneration: 4 };
  const main = { groupId: 'main', kind: 'main', cwd: '/mount/main', head: 'main-2', mountGeneration: 4 };
  const peer = { groupId: 'group-2', kind: 'branch', cwd: '/mount/group-2', head: 'main-2', mountGeneration: 4 };
  note(12, 'durable-group-observed', { workspace: { goalId: 'goal-1', runEpoch: 2 }, groups: [group, peer, main] });
  note(13, 'tool-issued', { id: 'wrong-receipt', actor: 'Expert', name: 'handoff', args: { opKey: 'submit-again' } });
  const wrongReply = { ...reply, attemptId: 'another-attempt', opKey: 'unrequested' };
  note(14, 'tool-result', { id: 'wrong-receipt', actor: 'Expert', name: 'handoff', text: JSON.stringify(wrongReply) });
  note(15, 'tool-issued', { id: 'wrong-durable', actor: 'Expert', name: 'handoff', args: { opKey: 'bad-tree', outcome: 'submit' } });
  const wrongTreeReply = { ...reply, opKey: 'bad-tree' };
  note(16, 'tool-result', { id: 'wrong-durable', actor: 'Expert', name: 'handoff', text: JSON.stringify(wrongTreeReply) });
  note(17, 'rpc-exit', { pid: 22, exit: 0 });
  const native = { id: 'native-1', generation: 2, status: 'completed' };
  snapshots.board.push({ seq: note(18, 'snapshot-observed'), label: 'after-exit', workspace: { goalId: 'goal-1', runEpoch: 2 },
    preparations: [
      { id: 'prep-old', goalId: 'goal-1', runEpoch: 1, callId: 'old-call', itemIndex: 0, name: 'Expert', phase: 'settled',
        native: { id: 'native-1', generation: 1, status: 'cancelled' } },
      { id: 'prep-new', goalId: 'goal-1', runEpoch: 2, callId: 'new-call', itemIndex: 0, name: 'Expert', phase: 'settled',
        native, admittedAt: 12, attemptId: 'attempt-2', executionId: 'execution-2', group: 'group-1' },
    ],
    executions: [{ id: 'execution-2', groupId: 'group-1', attempts: [{ attemptId: 'attempt-2', nativeJob: native, runEpoch: 2,
      cwd: group.cwd, generation: group.mountGeneration }] }],
    receipts: [
      { attemptId: 'attempt-2', opKey: 'submit', kind: 'handoff', runEpoch: 2, result: reply, state: 'succeeded' },
      { attemptId: 'another-attempt', opKey: 'unrequested', kind: 'handoff', runEpoch: 2, result: wrongReply, state: 'succeeded' },
      { attemptId: 'attempt-2', opKey: 'bad-tree', kind: 'handoff', runEpoch: 2,
        result: { ...wrongTreeReply, push: { ...wrongTreeReply.push, head: 'different' } }, state: 'succeeded' },
    ],
  });

  const result = teamWaitChain(trace, snapshots, 'observed');

  expect(result.jobs[0]).toMatchObject({ runEpoch: 1, native: { generation: 1 }, admissionVerified: false });
  expect(result.jobs[0]?.entry).toBeUndefined();
  expect(result.jobs[1]).toMatchObject({ runEpoch: 2, native: { generation: 2 }, admissionVerified: true, entry: { seq: entry },
    acceptance: { seq: acceptance }, firstRead: { toolCallId: 'read-call', path: 'src/x.txt' } });
  expect(result.toolBindings.find(tool => tool.id === 'deliver')).toMatchObject({ attemptId: 'attempt-2', operationKey: 'submit' });
  expect(result.handoffs[0]?.durable).toMatchObject({ attemptId: 'attempt-2', opKey: 'submit', state: 'succeeded' });
  expect(result.handoffs[1]?.durable).toBeUndefined();
  expect(result.receiptFailures).toEqual([
    { toolCallId: 'wrong-receipt', reasons: ['issuing attempt', 'issued operation key'] },
    { toolCallId: 'wrong-durable', reasons: ['no exact durable success receipt'] },
  ]);
  expect(result.mainlineIntegrations).toEqual([
    { toolCallId: 'deliver', teamId: 'goal-1', runEpoch: 2, head: 'main-2', observed: { seq: 13, label: undefined, stream: 'trace' },
      receiptToObservationMs: 1 },
  ]);
});

test('parallel activity is not added to the causal exit chain or counted as overlapping execution', () => {
  const { trace, snapshots, note } = recording();
  note(0, 'rpc-spawn', { pid: 50 });
  note(1, 'rpc-frame', { frame: { type: 'ready' } });
  note(2, 'user-goal');
  note(3, 'scripted-model-request', { actor: 'Main', first: true, id: 'main-call' });
  note(4, 'scripted-model-request', { actor: 'Unrelated', first: true, id: 'parallel-model' });
  note(5, 'tool-issued', { actor: 'Main', id: 'main-call', name: 'wait' });
  note(6, 'scripted-model-response', { actor: 'Main', id: 'main-call', outcome: 'tool' });
  note(11, 'tool-result', { actor: 'Main', id: 'main-call', name: 'wait', receivedOn: 'main-end' });
  note(12, 'scripted-model-request', { actor: 'Main', id: 'main-end' });
  note(13, 'scripted-model-response', { actor: 'Main', id: 'main-end', outcome: 'complete' });
  note(14, 'rpc-frame', { frame: { type: 'prompt_result', id: 'p0-turn', status: 'completed', sessionSettled: true } });
  note(15, 'scripted-model-response', { actor: 'Unrelated', id: 'parallel-model', outcome: 'complete' });
  note(16, 'rpc-exit', { pid: 50, exit: 0 });
  note(20, 'team-cleanup-check');
  note(21, 'team-cleanup', { state: 'verified' });

  const result = teamWaitChain(trace, snapshots, 'observed');

  expect(result.elapsedMs).toBe(16);
  expect(result.segments.find(segment => segment.ref === 'parallel-model')?.elapsedMs).toBe(11);
  expect(result.completionChain.flatMap(edge => edge.segment?.ref ?? [])).not.toContain('parallel-model');
  expect(result.longestEnvelope).toMatchObject({ ref: 'main-call', kind: 'native-wait-round-trip', elapsedMs: 5 });
  expect(result.longestAttributed?.kind).not.toBe('scripted-model-wait');
  expect(result.longestMeasuredToolActivity).toBeUndefined();
  expect(result.overlaps).toEqual([]);
  expect(result.unavailable.usefulOverlap).toBeDefined();
});

test('verified mounted writers are independently timed inside the scripted model envelope', () => {
  const { trace, snapshots, note } = recording();
  note(0, 'rpc-spawn', { pid: 71 });
  note(1, 'scripted-model-request', { actor: 'Main', first: true, id: 'main' });
  note(2, 'tool-issued', { actor: 'First', id: 'writer-1', name: 'bash' });
  note(3, 'tool-issued', { actor: 'Second', id: 'writer-2', name: 'bash' });
  note(4, 'fixture-hold-received', { id: 'hold-1', pid: 72 });
  note(5, 'integration-author-prefix-written', { actor: 'First', pid: 72 });
  note(6, 'fixture-hold-received', { id: 'hold-2', pid: 73 });
  note(7, 'integration-author-prefix-written', { actor: 'Second', pid: 73 });
  const proof = note(8, 'integration-overlapping-write-windows', { writers: [
    { actor: 'First', toolCallId: 'writer-1', pid: 72 },
    { actor: 'Second', toolCallId: 'writer-2', pid: 73 },
  ] });
  note(9, 'fixture-hold-replied', { id: 'hold-1', pid: 72, status: 204 });
  note(10, 'fixture-hold-replied', { id: 'hold-2', pid: 73, status: 204 });
  note(15, 'scripted-model-response', { actor: 'Main', id: 'main', outcome: 'complete' });
  note(16, 'rpc-exit', { pid: 71, exit: 0 });

  const result = teamWaitChain(trace, snapshots, 'observed');

  expect(result.segments.filter(segment => segment.kind === 'verified-mounted-tool-window').map(({ ref, elapsedMs }) => [ref, elapsedMs]))
    .toEqual([['writer-1', 4], ['writer-2', 3]]);
  expect(result.longestMeasuredToolActivity).toMatchObject({ ref: 'writer-1', elapsedMs: 4 });
  expect(result.overlaps).toMatchObject([{ kind: 'verified-mounted-writer-overlap', proof, from: 7, to: 9, elapsedMs: 2 }]);
});

test('loopback model timings and repeated wire IDs stay separate from scripted waits', () => {
  const { trace, snapshots, note } = recording();
  const captureId = 'capture', actor = 'Main', wireToolCallId = 'reused';
  note(0, 'rpc-spawn', { pid: 60 });
  for (const [turn, time, order] of [[1, 1, 20], [2, 10, 21]] as const) {
    const id = `model/${captureId}/${turn}`;
    note(time, 'model-provider-request', { id, actor, first: turn === 1 });
    note(time + 1, 'model-relay-send', { id, actor });
    note(time + 3, 'model-relay-headers', { id, status: 200 });
    note(time + 4, 'model-tool-issued', { captureId, requestId: id, actor, wireToolCallId, name: 'board', args: {}, order });
    note(time + 5, 'model-provider-response', { id, actor, outcome: 'tool' });
    note(time + 6, 'model-tool-observed', { captureId, actor, callId: wireToolCallId, issuedAt: order, name: 'board',
      occurrence: turn - 1, receivedOn: `model/${captureId}/${turn + 1}`, output: '{}' });
  }
  note(20, 'rpc-exit', { pid: 60, exit: 0 });

  const result = teamWaitChain(trace, snapshots, 'observed');

  expect(result.toolBindings.map(({ wireToolCallId, occurrence, source }) => ({ wireToolCallId, occurrence, source }))).toEqual([
    { wireToolCallId, occurrence: 0, source: 'real-model' },
    { wireToolCallId, occurrence: 1, source: 'real-model' },
  ]);
  expect(result.segments.filter(segment => segment.kind === 'model-provider-wait').map(segment => segment.elapsedMs)).toEqual([4, 4]);
  expect(result.segments.some(segment => segment.kind === 'scripted-model-wait')).toBe(false);
});

test('an unbound successful handoff fails verification without treating rejected or interrupted calls as successes', () => {
  const { trace, snapshots, note } = recording();
  note(0, 'rpc-spawn', { pid: 70 });
  note(1, 'tool-issued', { id: 'rejected', actor: 'Expert', name: 'handoff', args: { opKey: 'rejected' } });
  note(2, 'tool-result', { id: 'rejected', actor: 'Expert', name: 'handoff', error: true });
  note(3, 'tool-issued', { id: 'interrupted', actor: 'Expert', name: 'handoff', args: { opKey: 'interrupted' } });
  note(4, 'model-tool-observed', { captureId: 'capture', actor: 'Unbound', callId: 'unlinked', name: 'handoff', occurrence: 0,
    succeeded: true, output: JSON.stringify({ state: 'succeeded', attemptId: 'unverified', opKey: 'unlinked' }) });
  note(5, 'rpc-exit', { pid: 70, exit: 86 });

  const result = teamWaitChain(trace, snapshots, 'observed');

  expect(result.status).toBe('failed');
  expect(result.handoffs.map(row => row.response)).toEqual(['rejected', 'interrupted', 'succeeded']);
  expect(result.receiptFailures).toEqual([
    { toolCallId: 'model/capture/unlinked/5', reasons: ['unverified issuing attempt', 'unverified operation key'] },
  ]);
});
