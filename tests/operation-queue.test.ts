import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireOperation, releaseOperation, releaseOperationTransaction } from '../src/workspace/operation-queue.ts';
import { bindAttempt, closeAttempt, createPlanGroup, logicalGroup, pausePlanGroup, revisePlanGroup, startAttempt } from '../src/planning/plan.ts';
import { beginExecution } from './execution-fixture.ts';
import { openWorkspaceStore } from '../src/storage/workspace-store.ts';
import type { WorkspaceStore } from '../src/storage/workspace-store.ts';

const roots: string[] = [];
const handles = new Set<WorkspaceStore>();
const coordinator = 'coordinator';

afterEach(() => {
  for (const handle of handles) handle.close();
  handles.clear();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'conductor-operation-queue-'));
  roots.push(root);
  const connect = () => {
    const store = openWorkspaceStore(root, 'isolated');
    handles.add(store);
    return store;
  };
  const store = connect();
  store.start('Coordinate operation windows');
  const lease = store.claimCoordinator(coordinator);
  store.mutate(board => { board.workspace!.head = 'a'.repeat(64); });
  const producer = (group: string, name: string) => store.mutate(board => {
    const existing = board.groups?.find(entry => entry.groupId === group);
    if (!existing) createPlanGroup(board, group, { memberNames: [name] });
    else revisePlanGroup(board, group, existing.planRev, { memberNames: [...existing.memberNames ?? [], name] });
    const attempt = beginExecution(board, { name, parentSid: coordinator });
    const starting = startAttempt(board, attempt, `view-${group}`, `root-${group}`);
    return bindAttempt(board, starting, `session-${attempt.id}`);
  });
  return { store, connect, producer, lease };
}

test('subtree moves lock both ends; disjoint writes and matching paths in other groups can enter', async () => {
  const { store, connect, producer } = fixture();
  const peer = connect();
  const a = producer('backend', 'MoveTree'), b = producer('backend', 'EditTree'), c = producer('frontend', 'EditOwnTree');
  const entered: string[] = [];
  await acquireOperation(store, a, 'move', ['src/tree', 'out/tree']);
  const source = acquireOperation(peer, b, 'source', ['src\\tree\\child']).then(() => { entered.push('source'); });
  const destination = acquireOperation(peer, b, 'destination', ['out/tree/child']).then(() => { entered.push('destination'); });
  await acquireOperation(peer, b, 'sibling', ['src/tree-other']);
  await acquireOperation(peer, c, 'other-group', ['src/tree', 'out/tree']);
  expect(entered).toEqual([]);
  releaseOperation(store, a, 'move');
  await Promise.all([source, destination]);
  for (const callId of ['source', 'destination', 'sibling']) releaseOperation(peer, b, callId);
  releaseOperation(peer, c, 'other-group');
});

test('a multi-path window can be bypassed once; ticket records cannot revoke its reservation', async () => {
  const { store, connect, producer } = fixture();
  const peer = connect();
  const holder = producer('backend', 'HoldPath');
  const both = producer('backend', 'MovePair');
  const editor = producer('backend', 'EditPath');
  const independent = producer('tools', 'EditTools');
  await acquireOperation(store, holder, 'holder', ['src/old']);
  const order: string[] = [];
  const pair = acquireOperation(peer, both, 'pair', ['src/old', 'src/new']).then(() => { order.push('pair'); });
  store.mutate(board => {
    board.tickets.push({ id: 'record', name: 'Task', title: 'Work record', brief: 'Independent from the writer.',
      depends: ['unready'], executionIds: [both.id], recordStatus: 'cancelled' });
  });
  await acquireOperation(store, editor, 'bypass', ['src/new']);
  releaseOperation(store, editor, 'bypass');
  const later = acquireOperation(store, editor, 'later', ['src/new/child']).then(() => { order.push('later'); });
  await acquireOperation(peer, independent, 'independent', ['src/old']);
  expect(order).toEqual([]);
  releaseOperation(store, holder, 'holder');
  await pair;
  expect(order).toEqual(['pair']);
  releaseOperation(peer, both, 'pair');
  await later;
  expect(order).toEqual(['pair', 'later']);
  releaseOperation(store, editor, 'later');
  releaseOperation(peer, independent, 'independent');
});

test('a releasable branch fence does not unblock its waiters if the checkpoint transaction rolls back', async () => {
  const { store, connect, producer } = fixture();
  const peer = connect();
  const a = producer('backend', 'RunShell'), b = producer('backend', 'EditFile'), c = producer('frontend', 'RunOtherShell');
  await acquireOperation(store, a, 'shell', null);
  let entered = false;
  const edit = acquireOperation(peer, b, 'edit', ['src/file']).then(() => { entered = true; });
  expect(() => store.mutate((board, db) => {
    releaseOperationTransaction(board, db, a, 'shell');
    throw new Error('Checkpoint did not commit');
  })).toThrow('Checkpoint did not commit');
  await acquireOperation(peer, c, 'other-shell', null);
  expect(entered).toBe(false);
  expect(() => releaseOperation(peer, { ...a, authRev: a.authRev + 1 }, 'shell')).toThrow(/does not hold/);
  await expect(acquireOperation(peer, a, 'shell', null)).rejects.toThrow(/already used/);
  store.mutate((board, db) => releaseOperationTransaction(board, db, a, 'shell'));
  await edit;
  releaseOperation(peer, b, 'edit');
  releaseOperation(peer, c, 'other-shell');
});

test('pause and resume revoke queued keys without revoking a live holder', async () => {
  const { store, producer } = fixture();
  const a = producer('backend', 'HoldGroup'), b = producer('backend', 'WaitInGroup');
  const c = producer('backend', 'WaitForTeam');
  await acquireOperation(store, a, 'held', null);
  const pausedGroup = acquireOperation(store, b, 'group-waiter', ['src/file']).catch(error => error);
  store.mutate(board => pausePlanGroup(board, 'backend', logicalGroup(board, 'backend').planRev, true));
  store.mutate(board => pausePlanGroup(board, 'backend', logicalGroup(board, 'backend').planRev, false));
  expect(await pausedGroup).toMatchObject({ message: expect.stringContaining('cancelled') });
  const pausedTeam = acquireOperation(store, c, 'team-waiter', ['src/file']).catch(error => error);
  store.mutate(board => { board.paused = true; });
  await expect(acquireOperation(store, b, 'while-paused', ['src/file'])).rejects.toThrow(/not open/);
  store.mutate(board => { board.paused = false; });
  expect(await pausedTeam).toMatchObject({ message: expect.stringContaining('cancelled') });
  await expect(acquireOperation(store, b, 'group-waiter', ['src/file'])).rejects.toThrow(/already used/);
  let entered = false;
  const fresh = acquireOperation(store, c, 'fresh-key', ['src/file']).then(() => { entered = true; });
  const signal = new AbortController();
  const cancelled = acquireOperation(store, b, 'cancelled', ['src/file'], signal.signal).catch(error => error);
  signal.abort(new Error('Stop this call'));
  expect(await cancelled).toMatchObject({ message: 'Stop this call' });
  expect(entered).toBe(false);
  releaseOperation(store, a, 'held');
  await fresh;
  releaseOperation(store, c, 'fresh-key');
});

test('an unclaimed offer expires but an admitted holder retains its path until release', async () => {
  const { store, producer } = fixture();
  const a = producer('backend', 'HoldCamera'), b = producer('backend', 'MissCameraOffer');
  const c = producer('backend', 'ClaimCamera'), d = producer('backend', 'HoldPrinter');
  const camera = ['camera.txt'], printer = ['printer.txt'];
  await acquireOperation(store, a, 'camera-holder', camera);
  await acquireOperation(store, d, 'printer-holder', printer);
  const expired = acquireOperation(store, b, 'missed-offer', camera).catch(error => error);
  const nextCamera = acquireOperation(store, c, 'next-camera', camera);
  let nextPrinterEntered = false;
  const nextPrinter = acquireOperation(store, d, 'next-printer', printer).then(() => { nextPrinterEntered = true; });
  releaseOperation(store, a, 'camera-holder');
  const claimUntil = store.mutate((_board, db) => db.query<{ claim_until: number }, [string]>(
    'SELECT claim_until FROM workspace_operation_queue WHERE call_id = ?',
  ).get('missed-offer')!.claim_until);
  // Stall this caller's polling through the real lease deadline without stopping other app state.
  Bun.sleepSync(Math.max(0, claimUntil - Date.now() + 5));
  expect(await expired).toMatchObject({ message: expect.stringContaining('expired before it was claimed') });
  await nextCamera;
  await expect(acquireOperation(store, b, 'missed-offer', camera)).rejects.toThrow(/already used/);
  expect(nextPrinterEntered).toBe(false);
  releaseOperation(store, d, 'printer-holder');
  await nextPrinter;
  releaseOperation(store, c, 'next-camera');
  releaseOperation(store, d, 'next-printer');
});

test('the first wait hook can settle another connection’s holder before the waiter claims', async () => {
  const { store, connect, producer } = fixture();
  const peer = connect();
  const a = producer('backend', 'RunTerminal'), b = producer('backend', 'EditAfterTerminal');
  await acquireOperation(store, a, 'terminal', null);
  let settled = false;
  const next = acquireOperation(peer, b, 'next', ['src/file'], undefined, async () => {
    store.mutate((board, db) => releaseOperationTransaction(board, db, a, 'terminal'));
    settled = true;
  });
  expect(settled).toBe(true);
  await next;
  releaseOperation(peer, b, 'next');
});

test('hook failure withdraws an already offered reservation; abort also withdraws a stalled hook', async () => {
  const { store, connect, producer } = fixture();
  const peer = connect();
  const a = producer('backend', 'HoldWindow'), b = producer('backend', 'WaitWithHook'), c = producer('backend', 'UseReleasedWindow');
  await acquireOperation(store, a, 'holder', null);
  const failure = new Error('Settlement failed');
  await expect(acquireOperation(peer, b, 'failed-hook', null, undefined, async () => {
    releaseOperation(store, a, 'holder');
    throw failure;
  })).rejects.toThrow(failure.message);
  const mustNotWait = async () => { throw new Error('Abandoned reservation still blocks entry'); };
  await acquireOperation(store, a, 'fresh-holder', null, undefined, mustNotWait);

  const signal = new AbortController();
  const callback = Promise.withResolvers<void>();
  const stalled = acquireOperation(peer, b, 'stalled-hook', null, signal.signal, () => callback.promise).catch(error => error);
  releaseOperation(store, a, 'fresh-holder');
  const stopped = new Error('Do not enter after abort');
  signal.abort(stopped);
  expect(await stalled).toBe(stopped);
  await acquireOperation(store, c, 'after-abort', null, undefined, mustNotWait);
  callback.resolve();
  releaseOperation(store, c, 'after-abort');
});

test('an interrupted attempt cannot claim a queued key, and old-epoch holdings cannot block a new run', async () => {
  const { store, producer, lease } = fixture();
  const a = producer('backend', 'HoldPath'), b = producer('backend', 'WaitForPath');
  await acquireOperation(store, a, 'old-hold', ['src/file']);
  const refused = acquireOperation(store, b, 'old-request', ['src/file']).catch(error => error);
  store.mutate(board => closeAttempt(board, b, 'interrupt', 'Stop queued duty'));
  expect(await refused).toMatchObject({ message: expect.stringContaining('cancelled') });
  store.mutate(board => closeAttempt(board, a, 'interrupt', 'Old run shut down'));
  store.releaseCoordinator(lease);
  store.claimCoordinator(coordinator);
  const fresh = producer('backend', 'ClaimReleasedPath');
  await expect(acquireOperation(store, a, 'stale-callback', ['src/file'])).rejects.toThrow(/stale/);
  await acquireOperation(store, fresh, 'new-hold', ['src/file']);
  expect(() => releaseOperation(store, a, 'old-hold')).toThrow(/run epoch changed/);
  releaseOperation(store, fresh, 'new-hold');
});
