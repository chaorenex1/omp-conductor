import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exactNativeRef } from '../src/host/peer.ts';
import { WorkspaceOwner } from '../src/host/dispatch.ts';
import { controlLocation } from '../src/storage/control-db.ts';
import { openWorkspaceStore } from '../src/storage/workspace-store.ts';
import { connectCoordinatorProvider, serveCoordinatorProvider } from '../src/workspace/provider.ts';
import { workspaceBackend, type Workspace } from '../src/workspace/workspace.ts';
import { AgentRegistry } from '@oh-my-pi/pi-coding-agent/registry/agent-registry';

async function project(run: (root: string) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), 'conductor-host-ownership-'));
  try { await run(root); }
  finally { await rm(root, { recursive: true, force: true }); }
}

const unexpected = async () => { throw new Error('Unexpected mount operation.'); };

test('coordinator transfer keeps the provider reachable but cannot renew old epoch authority', () => project(async root => {
  const main = openWorkspaceStore(root);
  main.start('Partial result', 'Project request');
  const parentSid = 'hosting-main';
  const launchId = 'original-launch';
  const temporary = main.claimCoordinator('preparing', board => {
    board.hostMainSid = parentSid;
    board.workspace!.coordinatorLaunch = { id: launchId, runEpoch: board.workspace!.runEpoch, parent: 'Main',
      member: 'Main.Coordinator', callId: 'start', itemIndex: 0, phase: 'ready' };
  }, { preparation: true });
  const coordinator = openWorkspaceStore(root, temporary.goalId);
  const other = openWorkspaceStore(root);
  const instance = 'control-relay';
  let closed = 0;
  const workspace: Workspace = {
    openView: unexpected, inspect: unexpected, checkpoint: unexpected, capture: unexpected, snapshot: unexpected,
    async status() {
      return { instance, pid: process.pid, epoch: temporary.runEpoch, backend: workspaceBackend!, mountRoot: root,
        rootIdentity: `${instance}:root`, views: {} };
    },
    async close() { closed++; },
  };
  const relay = serveCoordinatorProvider(workspace, () => {
    const ws = main.view().workspace;
    if (ws?.goalId !== temporary.goalId || ws.runEpoch !== temporary.runEpoch || !ws.coordinator) throw new Error('stale run');
  });
  try {
    other.start('Independent result', 'Project request');
    const unrelated = other.claimCoordinator('other');
    const probe = connectCoordinatorProvider(relay.capability);
    expect((await probe.status()).instance).toBe(instance);
    probe.disconnect();
    expect(closed).toBe(0);

    const bound = coordinator.bindCoordinator(temporary, 'live-session');
    expect(bound).toEqual({ ...temporary, session: 'live-session' });
    expect(() => main.bindCoordinator(temporary, 'replacement')).toThrow();
    expect(() => main.releaseCoordinator(temporary)).toThrow();
    other.assertLease(unrelated);

    const remote = connectCoordinatorProvider(relay.capability);
    expect((await remote.status()).instance).toBe(instance);
    await remote.close();
    expect(closed).toBe(1);
    coordinator.mutate(board => { board.workspace!.coordinatorLaunch!.phase = 'admitted'; }, bound);
    const terminal = Promise.withResolvers<void>();
    const receipt = terminal.promise.then(() => main.settleCoordinatorLaunch(parentSid, launchId, bound.runEpoch));
    coordinator.releaseCoordinator(bound);
    expect(main.view().workspace?.coordinator).toBeUndefined();
    expect(main.view().workspace?.coordinatorLaunch?.phase).toBe('admitted');
    terminal.resolve();
    await receipt;
    expect(main.view().workspace?.coordinatorLaunch).toMatchObject({ phase: 'settled', settledAt: expect.any(Number) });

    const next = coordinator.claimCoordinator('next-run');
    expect(next.runEpoch).toBeGreaterThan(bound.runEpoch);
    main.settleCoordinatorLaunch(parentSid, launchId, bound.runEpoch, 'stale terminal');
    coordinator.assertLease(next);
    expect(coordinator.view().workspace?.coordinatorLaunch?.failure).toBeUndefined();
    const stale = connectCoordinatorProvider(relay.capability);
    try { await expect(stale.status()).rejects.toThrow('stale run'); }
    finally { stale.disconnect(); }
    other.assertLease(unrelated);
  } finally { relay.close(); coordinator.close(); other.close(); main.close(); }
}));

test('shutdown keeps exact ownership when lease release races a control database writer', () => project(async root => {
  const store = openWorkspaceStore(root);
  store.start('Shutdown ownership');
  const lease = store.claimCoordinator('coordinator');
  const owner = new WorkspaceOwner(store, root, lease, 'Coordinator', 'Main');
  const writer = new Database(controlLocation(root).file, { strict: true });
  let locked = false;
  const record = store.recordCleanupProgress.bind(store);
  store.recordCleanupProgress = (authority, progress) => {
    if (!locked && progress.stage === 'releasing') {
      writer.exec('BEGIN IMMEDIATE');
      locked = true;
    }
    record(authority, progress);
  };
  try {
    const started = performance.now();
    try {
      await expect(owner.drain()).rejects.toThrow(/lease remains protected/i);
      expect(locked).toBe(true);
      expect(performance.now() - started).toBeLessThan(2_200);
      expect(store.view().workspace).toMatchObject({ coordinator: { session: lease.session } });
    } finally { if (locked) writer.exec('ROLLBACK'); }
    await owner.drain();
    expect(store.view().workspace?.provider).toBeUndefined();
    expect(store.view().workspace?.coordinator).toBeUndefined();
  } finally { writer.close(); store.close(); }
}));

test('a parked native member cannot reuse the previous generation’s exact identity', () => project(async root => {
  const registry = AgentRegistry.global();
  const id = `Coordinator.${crypto.randomUUID()}`;
  const parent = 'Coordinator';
  const member = { id, displayName: id, kind: 'sub', parentId: parent, status: 'parked', session: null,
    sessionFile: join(root, 'parked.jsonl') } as const;
  const original = registry.register(member);
  try {
    expect(exactNativeRef(id, 'old', root, parent, original.generation)).toBe(original);
    registry.unregister(id, original);
    const replacement = registry.register(member);
    try {
      expect(exactNativeRef(id, 'old', root, parent, original.generation)).toBeUndefined();
      expect(exactNativeRef(id, 'new', root, parent, replacement.generation)).toBe(replacement);
    } finally { registry.unregister(id, replacement); }
  } finally { registry.unregister(id, original); }
}));
