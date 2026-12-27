import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { AsyncJobManager } from '@oh-my-pi/pi-coding-agent/async/job-manager';
import { AgentLifecycleManager } from '@oh-my-pi/pi-coding-agent/registry/agent-lifecycle';
import { AgentRegistry, type AgentRef } from '@oh-my-pi/pi-coding-agent/registry/agent-registry';
import type { SingleResult } from '@oh-my-pi/pi-coding-agent/task/task-details';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { getCall, ledgerTransaction } from '../src/workspace/checkpoints.ts';
import { beginOperation, endOperation } from '../src/collaboration/contributions.ts';
import { coordinatorNotices, recordCollaborationInput } from '../src/collaboration/collaboration.ts';
import { confirmControlStopped, feedbackStatus, receiveFeedback } from '../src/planning/control.ts';
import { bindAttempt, createPlanGroup, executions, pausePlanGroup, planExecution } from '../src/planning/plan.ts';
import { WorkspaceOwner } from '../src/host/dispatch.ts';
import { deliverFeedbackProgress } from '../src/tools/feedback.ts';
import { NativeJobAudit } from '../src/host/jobs.ts';
import { openWorkspaceStore, type WorkspaceLease, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { workspaceBackend, WorkspaceError, type Workspace } from '../src/workspace/workspace.ts';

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
    const lease = store.claimCoordinator('coordinator');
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

native('native items route independently to the default and explicit views without creating tickets', () => fixture(async (store, lease) => {
  store.mutate(board => {
    createPlanGroup(board, 'source', { memberNames: ['WriteSource'] });
    const paused = createPlanGroup(board, 'paused', { memberNames: ['PausedWriter'] });
    pausePlanGroup(board, paused.groupId, paused.planRev, true);
  }, lease);
  const owner = new WorkspaceOwner(store, store.baseline().root, lease, member, 'Main');
  const ctx = coordinatorContext();
  const admit = (name: string, itemIndex: number, actual = name) => owner.prepareExpert({
    name, member: `${member}.${actual}`, role: 'task', callId: 'native-batch', itemIndex,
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
    expect(store.view().tickets).toEqual([]);
    expect(executions(store.view())).toHaveLength(2);
    await expect(admit('WriteSource', 0, 'WriteSource2')).rejects.toThrow('The native spawn was already used.');
    expect(executions(store.view())).toHaveLength(2);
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
    const grant = await owner.prepareExpert({ member: `${member}.WriteFirst`, name: 'WriteFirst', role: 'task', callId: 'spawn', itemIndex: 0 });
    const bound = store.mutate(board => bindAttempt(board, grant.route.attempt, 'writer'), lease);
    await beginOperation(store, owner.provider!, bound, callId, ['first.txt']);
    writeFileSync(join(bound.cwd!, 'first.txt'), 'a real mounted edit', { flag: 'wx' });
    const writerAudit = new NativeJobAudit(jobs, bound.member);
    try {
      const jobId = jobs.register('bash', 'Transferred branch writer', () => finishWriter.promise.then(() => 'done'),
        { ownerId: bound.member, origin: 'command', toolCallId: callId });
      jobs.getJob(jobId)!.abortController.signal.addEventListener('abort', () => cancelled.resolve(), { once: true });
      await endOperation(store, owner.provider!, bound, callId, true, true,
        writerAudit.operationEvidence(callId, { ids: [jobId], foregroundSuccess: true }));
      const handedOffJobs = jobs.transferJobs(bound.member, member).map(job => ({ id: job.id, label: job.label }));
      grant.terminal({ id: bound.member, exitCode: 0, handedOffJobs } as SingleResult, true);
    } finally { writerAudit.close(); }
    owner.observe(ctx);
    store.mutate(board => { receiveFeedback(board, { intent: 'stop', text: 'Stop the team' }); });
    owner.kick();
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

for (const hasWarmReviver of [true, false]) test(`terminal experts are retained only with a warm route (${hasWarmReviver})`, () =>
  fixture(async (store, lease) => {
    const cwd = store.baseline().root;
    const rootIdentity = 'mock-mounted-root';
    const instance = 'fixture';
    const generation = store.mutate(board => {
      board.workspace!.provider = { state: 'starting', instance };
      const group = createPlanGroup(board, 'source', { memberNames: ['InspectSource'] });
      const generation = group.mountGeneration;
      group.view = { cwd, rootIdentity, epoch: lease.runEpoch, generation };
      return generation;
    }, lease);
    const unexpected = async () => { throw new Error('An already mounted, idle view must not reopen or write.'); };
    const workspace: Workspace = {
      openView: unexpected, inspect: unexpected, checkpoint: unexpected, capture: unexpected, snapshot: unexpected, async close() {},
      async status() { return { backend: workspaceBackend!, instance, pid: process.pid, epoch: lease.runEpoch, mountRoot: cwd,
        rootIdentity, views: { source: { cwd, rootIdentity, generation, seq: 0, writableHandles: 0 } } }; },
    };
    const owner = new WorkspaceOwner(store, cwd, lease, member, 'Main');
    owner.provider = workspace;
    owner.ensureProvider = async () => workspace;
    let available = hasWarmReviver;
    const lifecycle = AgentLifecycleManager.global();
    const property = 'hasConductorWarmReviver';
    const descriptor = Object.getOwnPropertyDescriptor(lifecycle, property);
    const registry = AgentRegistry.global();
    const ctx = coordinatorContext();
    let ref: AgentRef | undefined;
    Object.defineProperty(lifecycle, property, { configurable: true,
      value: (id: string, expected: AgentRef) => available && ref?.id === id && ref === expected });
    try {
      const grant = await owner.prepareExpert({ member: `${member}.InspectSource`, name: 'InspectSource', role: 'task', callId: 'spawn', itemIndex: 0 });
      const sid = 'parked-expert';
      const bound = store.mutate(board => bindAttempt(board, grant.route.attempt, sid), lease);
      const sessionFile = join(cwd, '.omp', 'mock-expert.jsonl');
      writeFileSync(sessionFile, JSON.stringify({ type: 'session', id: sid }));
      ref = registry.register({ kind: 'sub', parentId: member, id: bound.member, displayName: bound.member, status: 'parked',
        session: null, sessionFile });
      grant.terminal({ id: bound.member, exitCode: 0 } as SingleResult, true);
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
      try { await owner.drain(ctx); }
      finally {
        if (ref) registry.unregister(ref.id, ref);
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
