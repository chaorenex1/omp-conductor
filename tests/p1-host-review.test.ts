import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, writeFileSync, writeSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { AsyncJobManager } from '@oh-my-pi/pi-coding-agent/async/job-manager';
import { AgentLifecycleManager } from '@oh-my-pi/pi-coding-agent/registry/agent-lifecycle';
import { AgentRegistry, type AgentRef } from '@oh-my-pi/pi-coding-agent/registry/agent-registry';
import { getBundledAgent } from '@oh-my-pi/pi-coding-agent/task/agents';
import type { ExecutorOptions } from '@oh-my-pi/pi-coding-agent/task/executor';
import type { SingleResult } from '@oh-my-pi/pi-coding-agent/task/task-details';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { getCall, ledger, ledgerTransaction, recordCheckpoint } from '../src/workspace/checkpoints.ts';
import { beginOperation, endOperation } from '../src/collaboration/contributions.ts';
import { coordinatorNotices, recordCollaborationInput } from '../src/collaboration/collaboration.ts';
import { confirmControlStopped, feedbackStatus, receiveFeedback } from '../src/planning/control.ts';
import { createPlanGroup, executions, pausePlanGroup, planExecution, type SharedAssignment } from '../src/planning/plan.ts';
import { bindPreparedExpert, WorkspaceOwner } from '../src/host/dispatch.ts';
import { authorizeNativeTask, completeRouteStartup, consumeRoute, identifyNativeTask, pinNativeRoles, registerNativeParent,
  routeSubprocess } from '../src/host/route.ts';
import { deliverFeedbackProgress } from '../src/tools/feedback.ts';
import { NativeJobAudit } from '../src/host/jobs.ts';
import { controlLocation } from '../src/storage/control-db.ts';
import { epochRecoveryStatus } from '../src/storage/epoch-recovery.ts';
import { processIdentity } from '../src/storage/process-identity.ts';
import { openWorkspaceStore, type WorkspaceLease, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { acquireBranchSlot } from '../src/workspace/operation-queue.ts';
import { connectProvider } from '../src/workspace/provider.ts';
import { workspaceBackend, WorkspaceError, type Workspace } from '../src/workspace/workspace.ts';
import { rejectedOperation } from './p2-recovery-fixture.ts';

const native = test.skipIf(process.env.OMP_CONDUCTOR_LIVE !== '1');
const member = 'DeliveryLead';

async function fixture(run: (store: WorkspaceStore, lease: WorkspaceLease) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), 'conductor-p1-host-review-'));
  let store: WorkspaceStore | undefined;
  let failure: unknown;
  let retained = false;
  try {
    const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { stdio: 'ignore' });
    git('init', '-q');
    writeFileSync(join(root, 'input.txt'), 'input\n');
    git('add', 'input.txt');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Initial');
    store = openWorkspaceStore(root, 'local');
    store.start('Host control boundary');
    const lease = store.claimCoordinator(crypto.randomUUID());
    store.setBaseline(prepareBaseline(root), lease);
    store.mutate(board => { board.workspace!.coordinatorMember = member; }, lease);
    await run(store, lease);
  } catch (error) {
    if (error instanceof WorkspaceError && error.code === 'VIEWS_BUSY') {
      retained = true;
      throw new Error(`${error.message} Mounted fixture retained at ${root}`, { cause: error });
    }
    failure = error;
    throw error;
  } finally {
    store?.close();
    if (!retained) {
      try { await rm(root, { recursive: true, force: true }); }
      catch (error) {
        if (failure !== undefined) throw new AggregateError([failure, error], `Host fixture failed before directory cleanup: ${String(failure)}`);
        throw error;
      }
    }
  }
}

function coordinatorContext(jobs?: AsyncJobManager) {
  return { setInterval, clearTimer: clearInterval, getAsyncJobSnapshot: () => null,
    cancelAsyncJob: (id: string) => !!jobs?.cancel(id, { ownerId: member }) } as unknown as ExtensionContext;
}

async function launchExpert(owner: WorkspaceOwner, name: string, sid: string,
  run: (attempt: SharedAssignment) => Promise<SingleResult['handedOffJobs']> | SingleResult['handedOffJobs']) {
  const { lease, store, root } = owner;
  const member = `${owner.member}.${name}`;
  const agent = getBundledAgent('task')!;
  const callId = `spawn-${name}`;
  const parent = { agent: { id: owner.member, depth: 1 }, cwd: root,
    sessionManager: { getSessionId: () => lease.session } } as ExtensionContext;
  const unregister = registerNativeParent(parent, task => owner.prepareExpert(task));
  const admission: { attempt?: SharedAssignment } = {};
  try {
    const options = { id: member, cwd: root, parentAgentId: owner.member, parentToolCallId: callId,
      index: 0, agent, taskDepth: 1, task: 'Run the host review fixture.' } as ExecutorOptions;
    authorizeNativeTask(lease.session, callId);
    pinNativeRoles(lease.session, callId, {}, [{ agent, effectiveAgent: agent }]);
    identifyNativeTask(options, lease.session, 'task', false, name, agent);
    await routeSubprocess(async ({ cwd }) => {
      const child = { agent: { id: member, name: agent.name, kind: 'sub', depth: 2, parentId: owner.member }, cwd,
        sessionManager: { getSessionId: () => sid } } as ExtensionContext;
      const route = consumeRoute(child);
      if (route.kind !== 'expert') throw new Error('The native fixture did not enter its authorized expert route.');
      const remote = connectProvider(route.provider, route.attempt.group);
      try {
        const status = await remote.status();
        const mounted = status.views[route.attempt.group];
        expect(mounted).toMatchObject({ cwd, rootIdentity: route.attempt.rootIdentity, generation: route.attempt.generation });
        expect((await rejectedOperation(remote.capture(route.attempt.group))).message).toMatch(/no authenticated expert attempt/i);
        const attempt = store.mutate(board => route.attempt = bindPreparedExpert(board, route, sid), lease);
        admission.attempt = attempt;
        completeRouteStartup(child);
        const handedOffJobs = await run(attempt);
        return { id: member, exitCode: 0, handedOffJobs } as SingleResult;
      } finally { await remote.close(); }
    }, options);
    if (!admission.attempt) throw new Error('The native fixture returned without an admitted child.');
    return admission.attempt;
  } finally { unregister(); }
}

function mountedOwnerFixture(store: WorkspaceStore, lease: WorkspaceLease, name: string) {
  const cwd = store.baseline().root;
  const instance = 'mounted-fixture';
  const rootIdentity = `${instance}:mock-root`;
  const mountRoot = process.platform === 'win32' ? 'Z:\\' : cwd;
  const pid = process.pid;
  const identity = processIdentity(pid);
  store.mutate(board => {
    createPlanGroup(board, 'source', { memberNames: [name] });
  }, lease);
  const generation = ledger(store, 'source', tx => {
    const { board, group } = tx;
    board.workspace!.provider = { state: 'mounted', instance, pid, identity, mountRoot, rootIdentity };
    group.view = { cwd, rootIdentity, epoch: lease.runEpoch, generation: group.mountGeneration };
    recordCheckpoint(tx, { id: 'a'.repeat(64), seq: 0, changes: [], revisions: [] }, false, []);
    return group.mountGeneration;
  }, lease);
  const unexpected = async () => { throw new Error('An already mounted, idle view must not reopen or write.'); };
  const workspace: Workspace = {
    openView: unexpected, inspect: unexpected, checkpoint: unexpected, capture: unexpected, snapshot: unexpected, async close() {},
    async status() {
      return { backend: workspaceBackend!, instance, pid, epoch: lease.runEpoch, mountRoot, rootIdentity,
        views: { source: { cwd, rootIdentity, generation, seq: 0, writableHandles: 0 } } };
    },
  };
  const owner = new WorkspaceOwner(store, cwd, lease, member, 'Main');
  owner.provider = workspace;
  owner.ensureProvider = async () => workspace;
  return { owner, cwd, instance, pid, identity };
}

test('a control database write lock during provider close does not extend shutdown or lose ownership', () => fixture(async (store, lease) => {
  const root = store.baseline().root;
  const writer = new Database(controlLocation(root).file, { strict: true });
  const instance = 'close-lock';
  const provider = { state: 'starting', instance } as const;
  store.mutate(board => { board.workspace!.provider = provider; }, lease);
  const owner = new WorkspaceOwner(store, root, lease, member, 'Main');
  const unexpected = async () => { throw new Error('This shutdown must not open or modify a branch view.'); };
  let locked = false;
  owner.provider = {
    openView: unexpected, inspect: unexpected, checkpoint: unexpected, capture: unexpected, snapshot: unexpected,
    async status() {
      return { instance, pid: process.pid, epoch: lease.runEpoch, backend: workspaceBackend!, mountRoot: root,
        rootIdentity: instance, views: {} };
    },
    async close() {
      writer.exec('BEGIN IMMEDIATE');
      locked = true;
    },
  };
  const ctx = coordinatorContext();
  try {
    const started = performance.now();
    expect((await rejectedOperation(owner.drain(ctx))).message).toMatch(/clear the matching stopped provider registration/i);
    expect(locked).toBe(true);
    expect(performance.now() - started).toBeLessThan(2_200);
  } finally {
    if (locked) writer.exec('ROLLBACK');
    writer.close();
  }
  expect(store.view().workspace).toMatchObject({ coordinator: { session: lease.session }, provider });
  await owner.drain(ctx);
  const released = store.view().workspace!;
  expect(released.provider).toBeUndefined();
  expect(released.coordinator).toBeUndefined();
  expect(released.cleanupProgress?.stage).toBe('released');
}));

for (const lockedStage of ['stopping', 'releasing'] as const) test(`shutdown evidence with a transient ${lockedStage} write lock`, () =>
  fixture(async (store, lease) => {
    const root = store.baseline().root;
    const owner = new WorkspaceOwner(store, root, lease, member, 'Main');
    const ctx = coordinatorContext();
    using writer = new Database(controlLocation(root).file, { strict: true });
    const record = store.recordCleanupProgress.bind(store);
    let failure: unknown;
    store.recordCleanupProgress = (ownerLease, progress) => {
      if (progress.stage !== lockedStage || failure) return record(ownerLease, progress);
      writer.exec('BEGIN IMMEDIATE');
      try { record(ownerLease, progress); }
      catch (error) { failure = error; throw error; }
      finally { writer.exec('ROLLBACK'); }
    };

    if (lockedStage === 'releasing') {
      expect((await rejectedOperation(owner.drain(ctx))).message).toMatch(/could not save shutdown evidence/i);
      expect(store.view().workspace).toMatchObject({
        coordinator: { session: lease.session },
        cleanupProgress: { stage: 'blocked', blockers: expect.arrayContaining([expect.objectContaining({ resource: 'diagnostics' })]) },
      });
    }
    await owner.drain(ctx);
    expect(failure instanceof Error && 'code' in failure && failure.code).toBe('SQLITE_BUSY');
    const { cleanupProgress, coordinator, provider } = store.view().workspace!;
    expect(coordinator).toBeUndefined();
    expect(provider).toBeUndefined();
    expect(cleanupProgress).toMatchObject({
      stage: 'released', blockers: [], goalId: lease.goalId, runEpoch: lease.runEpoch, coordinatorSession: lease.session,
      completed: ['stopping', 'draining', 'checking', 'closing-provider', 'clearing-provider', 'releasing', 'released'],
    });
  }));

test('shutdown preserves an unfenced branch reservation and releases only after its holder settles', () => fixture(async (store, lease) => {
  store.mutate(board => createPlanGroup(board, 'source', { memberNames: ['HoldSlot'] }), lease);
  const owner = new WorkspaceOwner(store, store.baseline().root, lease, member, 'Main');
  const ctx = coordinatorContext();
  const release = await acquireBranchSlot(store, 'source', { lease });
  if (!release) throw new Error('Fixture could not reserve the branch slot.');
  try {
    expect((await rejectedOperation(owner.drain(ctx))).message).toMatch(/workspace write reservations are still active/i);
    expect(store.view().workspace).toMatchObject({
      coordinator: { session: lease.session },
      cleanupProgress: { stage: 'blocked', blockers: expect.arrayContaining([expect.objectContaining({ resource: 'branch-reservations' })]) },
    });
  } finally { release(); }
  await owner.drain(ctx);
  expect(store.view().workspace?.coordinator).toBeUndefined();
}));

test('shutdown does not report a drained workspace without a terminal executor callback', () => fixture(async (store, lease) => {
  const { owner } = mountedOwnerFixture(store, lease, 'AwaitTerminal');
  const ctx = coordinatorContext();
  const grant = await owner.prepareExpert({ member: `${member}.AwaitTerminal`, name: 'AwaitTerminal', role: 'task', callId: 'pending-terminal', itemIndex: 0 });
  try {
    expect((await rejectedOperation(owner.drain(ctx))).message).toMatch(/terminal callback.*timed out/i);
    const status = epochRecoveryStatus(store);
    expect(status?.cleanup).toMatchObject({
      stage: 'blocked', blockers: expect.arrayContaining([expect.objectContaining({ resource: 'native-terminals' })]),
    });
    expect(status?.cleanup?.completed).not.toContain('draining');
    expect(status?.owner.retained).toBe(true);
  } finally {
    grant.terminal(undefined, false);
    // A close acknowledgement cannot retire the fixture's still-live registration.
    expect((await rejectedOperation(owner.drain(ctx))).message).toMatch(/clear the matching stopped provider registration/i);
  }
  expect(executions(store.view())).toEqual([]);
}));

test('expert preparation rejects a registered provider that is still starting', () => fixture(async (store, lease) => {
  const { owner, instance, pid, identity } = mountedOwnerFixture(store, lease, 'RejectStarting');
  store.mutate(board => { board.workspace!.provider = { state: 'starting', instance, pid, identity }; }, lease);
  const rejected = await rejectedOperation(owner.prepareExpert({ member: `${member}.RejectStarting`, name: 'RejectStarting', role: 'task',
    callId: 'source-starting', itemIndex: 0 }));
  expect(rejected.message).toMatch(/provider run changed/i);
  expect(executions(store.view())).toEqual([]);
  expect(store.view().workspace?.provider).toEqual({ state: 'starting', instance, pid, identity });
}));

native('native items route independently to the default and explicit views without creating tickets', () => fixture(async (store, lease) => {
  store.mutate(board => {
    createPlanGroup(board, 'source', { memberNames: ['WriteSource'] });
    const paused = createPlanGroup(board, 'paused', { memberNames: ['PausedWriter'] });
    pausePlanGroup(board, paused.groupId, paused.planRev, true);
  }, lease);
  const owner = new WorkspaceOwner(store, store.baseline().root, lease, member, 'Main');
  const ctx = coordinatorContext();
  const admit = (name: string, itemIndex: number) => owner.prepareExpert({
    name, member: `${member}.${name}`, role: 'task', callId: 'native-batch', itemIndex,
  });
  const outcomes = await Promise.allSettled([admit('WriteSource', 0), admit('PausedWriter', 1), admit('ReadDefault', 2)]);
  let failure: unknown;
  try {
    const [left, refused, right] = outcomes;
    if (left.status === 'rejected') throw left.reason;
    if (right.status === 'rejected') throw right.reason;
    const [source, fallback] = [left.value, right.value];
    expect(refused.status).toBe('rejected');
    expect((refused as PromiseRejectedResult).reason.message).toContain('paused');
    expect(source.route.attempt.group).toBe('source');
    expect(fallback.route.attempt.group).not.toBe('source');
    expect(source.route.cwd).not.toBe(fallback.route.cwd);
    const board = store.view();
    expect(board.tickets).toEqual([]);
    expect(executions(board)).toEqual([]);
    expect(board.preparations?.filter(row => row.stage === 'awaiting-child').map(row => row.group)).toEqual([
      source.route.attempt.group, fallback.route.attempt.group,
    ]);
    expect((await rejectedOperation(admit('WriteSource', 0))).message).toContain('The native task request was already used.');
    expect(executions(store.view())).toEqual([]);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    for (const result of outcomes) if (result.status === 'fulfilled') result.value.terminal(undefined, false);
    try { await owner.drain(ctx); }
    catch (error) {
      if (failure !== undefined) throw new AggregateError([failure, error], `Host assertion failed before coordinator teardown: ${String(failure)}`);
      throw error;
    }
  }
}));

native('stop cancels only the proven transferred writer before awaiting its checkpoint', () => fixture(async (store, lease) => {
  store.mutate(board => createPlanGroup(board, 'source', { memberNames: ['WriteFirst'] }), lease);
  const jobs = new AsyncJobManager({});
  const ownerAudit = new NativeJobAudit(jobs, member);
  const owner = new WorkspaceOwner(store, store.baseline().root, lease, member, 'Main', undefined, 'handoff', ownerAudit);
  const ctx = coordinatorContext(jobs);
  const finishWriter = Promise.withResolvers<void>();
  const finishOther = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  const otherId = jobs.register('bash', 'Unrelated owner work', () => finishOther.promise.then(() => 'done'), { ownerId: member });
  const other = jobs.getJob(otherId)!;
  const callId = 'transferred-write';
  const mutate = store.mutate;
  store.mutate = (change, lease) => {
    const result = mutate(change, lease);
    if (store.view().control?.mode === 'stopped') stopped.resolve();
    return result;
  };
  try {
    const bound = await launchExpert(owner, 'WriteFirst', 'writer', async bound => {
      await beginOperation(store, owner.provider!, bound, callId, ['first.txt']);
      writeFileSync(join(bound.cwd!, 'first.txt'), 'a real mounted edit', { flag: 'wx' });
      const writerAudit = new NativeJobAudit(jobs, bound.member);
      try {
        const jobId = jobs.register('bash', 'Transferred branch writer', () => finishWriter.promise.then(() => 'done'),
          { ownerId: bound.member, origin: 'command', toolCallId: callId });
        const writer = jobs.getJob(jobId)!;
        writer.abortController.signal.addEventListener('abort', () => cancelled.resolve(), { once: true });
        await endOperation(store, owner.provider!, bound, callId, true, true,
          writerAudit.operationEvidence(callId, { ids: [jobId], foregroundSuccess: true }));
        return jobs.transferJobs(bound.member, member).map(job => {
          expect(job.id).toBe(writer.id);
          return { ...job, generation: writer.generation };
        });
      } finally { writerAudit.close(); }
    });
    owner.observe(ctx);
    store.mutate(board => { receiveFeedback(board, { intent: 'stop', text: 'Stop the team' }); });
    await cancelled.promise;
    expect(other.status).toBe('running');
    expect(store.view().control?.mode).toBe('stopping');
    expect(store.read((board, db) => getCall(ledgerTransaction(board, db, 'source'), bound.attemptId, callId)?.phase)).toBe('held');
    finishWriter.resolve();
    finishOther.resolve();
    await stopped.promise;
    const settled = store.read((board, db) => getCall(ledgerTransaction(board, db, 'source'), bound.attemptId, callId));
    expect(settled).toMatchObject({ phase: 'settled', result: { status: 'failed' } });
    expect(planExecution(store.view(), bound.id).active).toBeUndefined();
  } finally {
    finishWriter.resolve();
    finishOther.resolve();
    try {
      await Promise.allSettled(jobs.getAllJobs({ ownerId: member }).map(job => job.promise));
      await owner.drain(ctx);
    } finally { store.mutate = mutate; await jobs.dispose(); }
  }
}));

native('the last native handle settles a routed terminal write without another tool, job event, or board tick', () => fixture(async (store, lease) => {
  const group = store.mutate(board => createPlanGroup(board, 'source', { memberNames: ['WriteSource'] }).groupId, lease);
  const owner = new WorkspaceOwner(store, store.baseline().root, lease, member, 'Main');
  const ctx = { getAsyncJobSnapshot: () => null } as unknown as ExtensionContext;
  const callId = 'write-with-held-handle';
  let fd: number | undefined;
  let unwatch: (() => void) | undefined;
  try {
    owner.observe(ctx);
    const attempt = await launchExpert(owner, 'WriteSource', 'writer-holding-native-handle', async attempt => {
      await beginOperation(store, owner.provider!, attempt, callId, ['open-file.txt']);
      fd = openSync(join(attempt.cwd!, 'open-file.txt'), 'wx');
      writeSync(fd, 'actual mounted bytes');
      expect(await endOperation(store, owner.provider!, attempt, callId, true)).toMatchObject({ status: 'pending' });
      return undefined;
    });
    expect((await owner.provider!.status()).views[group]?.writableHandles).toBeGreaterThan(0);
    const operation = () => store.read((board, db) => getCall(ledgerTransaction(board, db, group), attempt.attemptId, callId));
    expect(operation()?.phase).toBe('terminal');
    const settled = Promise.withResolvers<void>();
    unwatch = store.watchSignals(signal => {
      if (signal.type === 'branch-available' && signal.groupId === group && operation()?.phase === 'settled') settled.resolve();
    });
    closeSync(fd!);
    fd = undefined;
    if (operation()?.phase === 'settled') settled.resolve();
    await settled.promise;
    expect(operation()).toMatchObject({ phase: 'settled', result: {
      status: 'succeeded', changes: [expect.objectContaining({ files: [expect.objectContaining({ path: 'open-file.txt' })] })],
    } });
    expect((await owner.provider!.status()).views[group]?.writableHandles).toBe(0);
  } finally {
    unwatch?.();
    if (fd !== undefined) closeSync(fd);
    await owner.drain(ctx);
  }
}));

for (const hasWarmReviver of [true, false]) test(`terminal experts are retained only with a warm route (${hasWarmReviver})`, () =>
  fixture(async (store, lease) => {
    const { owner, cwd } = mountedOwnerFixture(store, lease, 'InspectSource');
    let available = hasWarmReviver;
    const lifecycle = AgentLifecycleManager.global();
    const property = 'hasConductorWarmReviver';
    const descriptor = Object.getOwnPropertyDescriptor(lifecycle, property);
    const registry = AgentRegistry.global();
    const ctx = coordinatorContext();
    const parked: { ref?: AgentRef } = {};
    Object.defineProperty(lifecycle, property, { configurable: true,
      value: (id: string, expected: AgentRef) => available && parked.ref?.id === id && parked.ref === expected });
    try {
      const sid = 'parked-expert';
      const bound = await launchExpert(owner, 'InspectSource', sid, bound => {
        const sessionFile = join(cwd, '.omp', 'mock-expert.jsonl');
        writeFileSync(sessionFile, JSON.stringify({ type: 'session', id: sid }));
        parked.ref = registry.register({ kind: 'sub', parentId: member, id: bound.member, displayName: bound.member, status: 'parked',
          session: null, sessionFile });
        return undefined;
      });
      const ref = parked.ref;
      if (!ref) throw new Error('The native parked fixture did not enter.');
      await owner.reconcile();
      if (hasWarmReviver) {
        expect(planExecution(store.view(), bound.id).active?.sid).toBe(sid);
        expect(registry.get(ref.id)).toBe(ref);
        available = false;
        await owner.reconcile();
      }
      const execution = planExecution(store.view(), bound.id);
      expect(execution.active).toBeUndefined();
      expect(execution.history).toMatchObject([{ sid, state: 'interrupted' }]);
      expect(registry.get(ref.id)).toBeUndefined();
    } finally {
      try { expect((await rejectedOperation(owner.drain(ctx))).message).toMatch(/clear the matching stopped provider registration/i); }
      finally {
        if (parked.ref) registry.unregister(parked.ref.id, parked.ref);
        if (descriptor) Object.defineProperty(lifecycle, property, descriptor);
        else Reflect.deleteProperty(lifecycle, property);
      }
    }
  }));

test('native IRC refuses a replacement generation without changing ordinary sends', () => {
  const preload = fileURLToPath(new URL('../bin/shared-hooks.ts', import.meta.url));
  const boundary = new URL('../src/host/boundary.ts', import.meta.url).href;
  execFileSync(process.execPath, ['--no-env-file', '--no-install', '--preload', preload, '--eval', `
    import assert from 'node:assert/strict';
    import { AgentRegistry } from '@oh-my-pi/pi-coding-agent/registry/agent-registry';
    import { executeSend } from '@oh-my-pi/pi-coding-agent/irc/messaging';
    import { bindWorkspaceIrc } from ${JSON.stringify(boundary)};
    const registry = AgentRegistry.global();
    const received = [];
    const register = (owner) => registry.register({ kind: 'sub', id: 'Lead.Reader', displayName: 'Reader', parentId: 'Lead',
      session: { async deliverIrcMessage(message) { received.push([owner, message.from, message.body]); return 'injected'; } } });
    const original = register('original');
    const send = message => executeSend({ registry, senderId: 'Lead' }, { to: 'Lead.Reader', message });
    assert.equal((await bindWorkspaceIrc('Lead', original, () => send('first'))).details.receipts[0].outcome, 'injected');
    registry.unregister(original.id, original);
    register('replacement');
    const refused = await bindWorkspaceIrc('Lead', original, () => send('stale'));
    assert.equal(refused.isError, true);
    assert.match(refused.details.receipts[0].error, /recipient is no longer current/);
    assert.equal((await send('ordinary')).details.receipts[0].outcome, 'injected');
    assert.deepEqual(received, [['original', 'Lead', 'first'], ['replacement', 'Lead', 'ordinary']]);
  `], { stdio: 'pipe' });
});

test('coordinator supervision does not resend old notices and only reports new changes', () => fixture(async (store, lease) => {
  store.mutate((board, db) => recordCollaborationInput(board, db, {
    kind: 'ready', groupId: 'source', key: 'old-ready', summary: 'Old release',
  }), lease);
  const start = coordinatorNotices(store);
  expect(start.items).toEqual([]);
  store.mutate((board, db) => recordCollaborationInput(board, db, {
    kind: 'outdated', groupId: 'source', key: 'new-outdated', summary: 'New input revision',
  }), lease);
  const page = coordinatorNotices(store, start.nextCursor);
  expect(page.items).toMatchObject([{ kind: 'outdated', summary: 'New input revision' }]);
  expect(coordinatorNotices(store, page.nextCursor).items).toEqual([]);
}));

test('native progress sent before stop settlement cannot count as an executed reply', () => fixture(async (store, lease) => {
  const feedbackId = store.mutate(board => receiveFeedback(board, { intent: 'stop', text: 'Stop the team' }).feedbackId, lease);
  const delivery = Promise.withResolvers<void>();
  const nativeReply = { content: [{ type: 'text' as const, text: 'Delivered' }],
    details: { message: { op: 'send', receipts: [{ to: 'Main', outcome: 'injected' }] } } };
  const earlier = deliverFeedbackProgress(store, lease, store.view(), 'Main', { feedbackIds: [feedbackId], text: 'Draining' }, async () => {
    await delivery.promise;
    return nativeReply;
  });
  store.mutate(board => { confirmControlStopped(board); }, lease);
  delivery.resolve();
  expect(await earlier).toEqual(nativeReply);
  expect(feedbackStatus(store.view())[0]).toMatchObject({ replied: false, replies: [{ text: 'Draining', executed: false }] });
  await deliverFeedbackProgress(store, lease, store.view(), 'Main', { feedbackIds: [feedbackId], text: 'Stopped' }, async () => nativeReply);
  expect(feedbackStatus(store.view())[0]).toMatchObject({ replied: true });
}));
