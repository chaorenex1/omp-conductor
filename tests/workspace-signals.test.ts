import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { consumerWake } from '../src/host/wakes.ts';
import type { Board } from '../src/planning/model.ts';
import { createPlanGroup, startAttempt } from '../src/planning/plan.ts';
import { todoOwner, type TodoWrite } from '../src/planning/team-todo.ts';
import { preparePublication, savePublicationPlan, type PublicationPlan } from '../src/publication/publication-state.ts';
import { openWorkspaceStore, type WorkspaceSignal, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { ledgerTransaction, putCall, terminalWindowGroups, type OperationRecord } from '../src/workspace/checkpoints.ts';
import { acquireBranchSlot, branchWakeVersion } from '../src/workspace/operation-queue.ts';
import { beginExecution } from './execution-fixture.ts';

const roots: string[] = [];
const stores = new Set<WorkspaceStore>();

afterEach(() => {
  for (const store of stores) store.close();
  stores.clear();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'conductor-signals-'));
  roots.push(root);
  const store = openWorkspaceStore(root, 'local');
  stores.add(store);
  store.start('Watch committed progress');
  const lease = store.claimCoordinator('coordinator', board => {
    board.hostMainSid = 'main';
    board.workspace!.coordinatorMember = 'Coordinator';
  });
  return { root, store, lease };
}

function observe(store: WorkspaceStore, accepts: (signal: WorkspaceSignal) => boolean) {
  const signals: WorkspaceSignal[] = [];
  const first = Promise.withResolvers<WorkspaceSignal>();
  const stop = store.watchSignals(signal => {
    signals.push(signal);
    if (accepts(signal)) first.resolve(signal);
  });
  return { signals, first: first.promise, stop };
}

test('same-connection plan commits wake a projection without exposing a failed record transaction', async () => {
  const { store, lease } = fixture();
  const actor = { ...lease, actorSid: lease.session };
  const wake = observe(store, signal => signal.type === 'board');
  const before = store.view().workspace!.goalRev;
  const todo: TodoWrite = { op: 'init', list: [{ phase: 'Work', items: ['Ship the scoped change'] }] };
  const authorize = (board: Board) => todoOwner(board, actor);
  store.mutate((_board, db) => db.exec(`CREATE TRIGGER reject_plan BEFORE INSERT ON workspace_record_receipts
    WHEN NEW.call_id='reject' BEGIN SELECT RAISE(ABORT,'receipt rejected'); END;`), lease);
  expect(() => store.applyTodo(actor, 'reject', todo, authorize)).toThrow('receipt rejected');
  expect(store.view().todos).toBeUndefined();
  const applied = store.applyTodo(actor, 'apply', todo, authorize);
  expect(await wake.first).toMatchObject({ goalId: lease.goalId, runEpoch: lease.runEpoch, type: 'board' });
  expect(store.view().todos).toEqual([applied]);
  expect(store.view().workspace!.goalRev).toBe(before);
  expect(wake.signals.map(signal => signal.type)).toEqual(['board']);
});

test('a commit made while a subscriber handles the previous hint remains visible', async () => {
  const { store, lease } = fixture();
  const seen: number[] = [];
  const delivered = Promise.withResolvers<void>();
  store.watchSignals(signal => {
    if (signal.type !== 'board') return;
    seen.push(signal.seq);
    if (seen.length === 1) {
      store.mutate(board => { board.decisions.push('Second commit during hint delivery'); }, lease);
    } else delivered.resolve();
  });
  const initial = store.view().decisions;
  store.mutate(board => { board.decisions.push('First commit after registration'); }, lease);
  await delivered.promise;
  expect(seen[1]).toBeGreaterThan(seen[0]!);
  expect(store.view().decisions).toEqual([...initial, 'First commit after registration', 'Second commit during hint delivery']);
});

test('branch reservation release wakes only its group, without editing the board', async () => {
  const { root, store, lease } = fixture();
  store.mutate(board => {
    board.workspace!.head = 'old-head';
    createPlanGroup(board, 'source');
    createPlanGroup(board, 'checks');
    board.workspace!.head = 'new-head';
  }, lease);
  const peer = openWorkspaceStore(root, 'local');
  stores.add(peer);
  const release = await acquireBranchSlot(peer, 'source', { lease });
  const wake = observe(store, signal => signal.type === 'branch-available');
  const prior = store.view();
  const priorVersion = store.read((board, db) => branchWakeVersion(board, db, 'source'));
  const otherVersion = store.read((board, db) => branchWakeVersion(board, db, 'checks'));
  expect(release).toBeDefined();
  release!();
  expect(await wake.first).toMatchObject({ goalId: lease.goalId, runEpoch: lease.runEpoch, type: 'branch-available', groupId: 'source' });
  expect(store.read((board, db) => branchWakeVersion(board, db, 'source'))).toBe(priorVersion + 1);
  expect(store.read((board, db) => branchWakeVersion(board, db, 'checks'))).toBe(otherVersion);
  expect(store.view()).toEqual(prior);
  const scoped = consumerWake(store, lease, new Set(['source']));
  expect(scoped?.groups).toEqual(['source']);
  expect([...scoped!.keys.keys()]).toEqual(['source']);
  expect(wake.signals.map(signal => signal.type)).toEqual(['branch-available']);
});

test('a closed publication window invalidates pending sync even when the target did not advance', async () => {
  const { store, lease } = fixture();
  store.mutate(board => {
    board.workspace!.head = 'base';
    createPlanGroup(board, 'source');
    board.workspace!.head = 'target';
  }, lease);
  const initial = consumerWake(store, lease)?.keys.get('source');
  const wake = observe(store, signal => signal.type === 'sync-target');
  const plan: PublicationPlan = {
    id: 'window', kind: 'writeback', sourceGroup: 'source', expectedMain: 'target', workRev: 0,
    executor: { pid: process.pid, providerInstance: 'provider' }, checkpointId: 'base', durableSeq: 0, fenceToken: 'reservation',
    attemptIds: [], selected: [], treeRef: 'target', remaining: [], checks: [], items: [], receipts: [], state: 'prepared',
    intent: { ...lease, actorSid: lease.session, attemptId: 'coordinator', opKey: 'reserve', kind: 'writeback',
      expectedRevision: store.view().workspace!.goalRev },
  };
  store.mutate((board, db) => preparePublication(board, db, plan), lease);
  store.mutate((board, db) => savePublicationPlan(board, db, { ...plan, state: 'aborted' }), lease);

  expect(await wake.first).toMatchObject({ goalId: lease.goalId, runEpoch: lease.runEpoch, type: 'sync-target' });
  expect(store.view().workspace!.head).toBe('target');
  expect(store.view().publicationPending).toBeUndefined();
  expect(initial).toBeDefined();
  expect(consumerWake(store, lease)?.keys.get('source')).not.toBe(initial);
});

test('authority delivered across processes and resubscription does not replay the prior epoch', async () => {
  const { root, store, lease } = fixture();
  const original = observe(store, signal => signal.type === 'authority');
  expect(store.view().control).toBeUndefined();
  const child = Bun.spawnSync([process.execPath, '-e', `
    import { openWorkspaceStore } from ${JSON.stringify(import.meta.resolve('../src/storage/workspace-store.ts'))};
    import { submitUserFeedback } from ${JSON.stringify(import.meta.resolve('../src/tools/feedback.ts'))};
    const peer = openWorkspaceStore(${JSON.stringify(root)}, 'local');
    try { submitUserFeedback(peer, 'main', 'New direction from Main', 'direction'); }
    finally { peer.close(); }
  `]);
  expect({ exit: child.exitCode, stderr: child.stderr.toString() }).toEqual({ exit: 0, stderr: '' });
  const delivered = await original.first;
  expect(delivered).toMatchObject({ goalId: lease.goalId, runEpoch: lease.runEpoch, type: 'authority' });
  expect(store.view().control?.feedback.map(record => record.text)).toEqual(['New direction from Main']);
  original.stop();
  const stoppedAt = original.signals.length;

  store.releaseCoordinator(lease);
  const successor = store.claimCoordinator('successor');
  const restored = observe(store, signal => signal.type === 'authority');
  expect(store.view().workspace!.runEpoch).toBe(successor.runEpoch);
  store.mutate(board => { board.paused = true; }, successor);
  expect(await restored.first).toMatchObject({ goalId: successor.goalId, runEpoch: successor.runEpoch, type: 'authority' });
  expect(restored.signals.every(signal => signal.runEpoch === successor.runEpoch && signal.seq > delivered.seq)).toBe(true);
  expect(original.signals).toHaveLength(stoppedAt);
});

test('a terminal ledger fact wakes once even when the board snapshot never changed', async () => {
  const { root, store, lease } = fixture();
  const attempt = store.mutate(board => {
    board.workspace!.head = 'base';
    createPlanGroup(board, 'source', { memberNames: ['Writer'] });
    createPlanGroup(board, 'checks');
    return startAttempt(board, beginExecution(board, { name: 'Writer', parentSid: lease.session }), root, 'source-view');
  }, lease);
  const previous = store.view();
  const wake = observe(store, signal => signal.type === 'branch-terminal');
  const call: OperationRecord = { attempt, callId: 'tool', start: { id: 'before', seq: 0 }, paths: null, phase: 'running' };
  const record = (value: OperationRecord) => store.mutate((board, db) => putCall(ledgerTransaction(board, db, 'source'), value), lease);
  record(call);
  expect(terminalWindowGroups(store, lease)).toEqual([]);
  const terminal: OperationRecord = { ...call, phase: 'terminal', terminalSeq: 1, success: true };
  record(terminal);
  const signal = await wake.first;
  expect(signal).toMatchObject({ goalId: lease.goalId, runEpoch: lease.runEpoch, groupId: 'source' });
  expect(terminalWindowGroups(store, lease, new Set(['checks']))).toEqual([]);
  expect(terminalWindowGroups(store, lease, new Set(['source']))).toEqual(['source']);
  expect(store.view()).toEqual(previous);

  record(terminal);
  const next = observe(store, value => value.type === 'board');
  store.mutate(board => { board.decisions.push('A separate commit'); }, lease);
  expect((await next.first).seq).toBeGreaterThan(signal.seq);
  expect(wake.signals.filter(value => value.type === 'branch-terminal')).toEqual([signal]);
});
