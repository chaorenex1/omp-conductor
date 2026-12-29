import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Board } from '../src/planning/model.ts';
import { todoOwner, type TodoWrite } from '../src/planning/team-todo.ts';
import { openWorkspaceStore, type WorkspaceSignal, type WorkspaceStore } from '../src/storage/workspace-store.ts';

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
  const store = openWorkspaceStore(root);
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

test('a different team cannot wake a subscriber bound to this team', async () => {
  const { root, store, lease } = fixture();
  const peer = openWorkspaceStore(root);
  stores.add(peer);
  peer.start('Independent sibling');
  const other = peer.claimCoordinator('other-coordinator');
  const wake = observe(store, signal => signal.type === 'board');
  peer.mutate(board => { board.decisions.push('Peer only'); }, other);
  store.mutate(board => { board.decisions.push('Chosen team only'); }, lease);
  expect(await wake.first).toMatchObject({ goalId: lease.goalId, runEpoch: lease.runEpoch, type: 'board' });
  expect(wake.signals.map(signal => signal.goalId)).toEqual([lease.goalId]);
  expect(store.view().decisions).toEqual(['Chosen team only']);
  expect(peer.view().decisions).toEqual(['Peer only']);
});

test('authority delivered across processes and resubscription does not replay the prior epoch', async () => {
  const { root, store, lease } = fixture();
  const original = observe(store, signal => signal.type === 'authority');
  expect(store.view().control).toBeUndefined();
  const child = Bun.spawnSync([process.execPath, '-e', `
    import { openWorkspaceStore } from ${JSON.stringify(import.meta.resolve('../src/storage/workspace-store.ts'))};
    import { submitUserFeedback } from ${JSON.stringify(import.meta.resolve('../src/tools/feedback.ts'))};
    const peer = openWorkspaceStore(${JSON.stringify(root)}, ${JSON.stringify(lease.goalId)});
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
