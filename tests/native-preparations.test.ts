import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { AsyncJobManager, type AsyncJob } from '@oh-my-pi/pi-coding-agent/async/job-manager';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { WorkspaceOwner } from '../src/host/dispatch.ts';
import { NativeJobAudit } from '../src/host/jobs.ts';
import { preparationOwnerState, projectPreparations, type PreparationClock, type PreparationView } from '../src/host/preparations.ts';
import type { NativeTask } from '../src/host/route.ts';
import { receiveFeedback } from '../src/planning/control.ts';
import { createPlanGroup, executions } from '../src/planning/plan.ts';
import { epochRecoveryStatus } from '../src/storage/epoch-recovery.ts';
import { openWorkspaceStore, type WorkspaceLease, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { workspaceBackend, type Workspace } from '../src/workspace/workspace.ts';

class ManualClock implements PreparationClock {
  private tick = 0;
  private date = 1_800_000_000_000;
  private readonly timers = new Set<{ due: number; callback: () => void }>();

  now() { return this.tick; }
  wall() { return this.date; }
  jumpWall(ms: number) { this.date += ms; }

  schedule(callback: () => void, delayMs: number) {
    const timer = { due: this.tick + delayMs, callback };
    this.timers.add(timer);
    return () => { this.timers.delete(timer); };
  }

  advance(ms: number) {
    const target = this.tick + ms;
    for (;;) {
      let next: { due: number; callback: () => void } | undefined;
      for (const timer of this.timers) {
        if (timer.due <= target && (!next || timer.due < next.due)) next = timer;
      }
      if (!next) break;
      this.timers.delete(next);
      this.date += next.due - this.tick;
      this.tick = next.due;
      next.callback();
    }
    this.date += target - this.tick;
    this.tick = target;
  }
}

const parent = 'DispatchLead';
const task = (name: string, callId: string, itemIndex = 0): NativeTask => ({
  name, callId, itemIndex, member: `${parent}.${name}`, role: 'task', assignment: `Investigate ${name}`,
});

type Fixture = {
  root: string;
  store: WorkspaceStore;
  lease: WorkspaceLease;
  manager: AsyncJobManager;
  audit: NativeJobAudit;
  clock: ManualClock;
  mount: PromiseWithResolvers<Workspace>;
  opened: PromiseWithResolvers<{ groupId: string; generation: number }>;
  openedBoth: PromiseWithResolvers<void>;
  continueOpen: PromiseWithResolvers<void>;
  finish: PromiseWithResolvers<string>;
  operations: Promise<unknown>[];
  openCalls: { groupId: string; generation: number }[];
  releaseCalls: string[];
  provider: Workspace;
  owner: WorkspaceOwner;
  observe(request: NativeTask, requestId: string, id: string, run?: () => Promise<string>, coordinator?: WorkspaceOwner):
    { job: AsyncJob; key: { id: string; generation: number; ownerId: string } };
  prepare(request: NativeTask, requestId: string, signal?: AbortSignal, coordinator?: WorkspaceOwner):
    Promise<{ error: unknown } | { value: unknown }>;
  row(requestId: string): PreparationView;
};

async function withPreparation(run: (f: Fixture) => Promise<void>) {
  const f = preparationFixture();
  try { await run(f); }
  finally {
    f.mount.resolve(f.provider);
    f.continueOpen.resolve();
    f.finish.resolve('released during test teardown');
    await Promise.allSettled(f.operations);
    f.audit.close();
    try { await f.manager.dispose(); }
    finally {
      f.store.close();
      rmSync(f.root, { recursive: true, force: true });
    }
  }
}

function preparationFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'conductor-native-prepare-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init', '-qb', 'main');
  writeFileSync(join(root, 'x.txt'), 'original\n');
  git('add', 'x.txt');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'initial');
  const store = openWorkspaceStore(root);
  store.start('Observe the verified branch preparation without writing.');
  const lease = store.claimCoordinator('preparation-coordinator', board => { board.workspace!.coordinatorMember = parent; });
  store.setBaseline(prepareBaseline(root), lease);
  const manager = new AsyncJobManager({});
  const audit = new NativeJobAudit(manager, parent);
  const clock = new ManualClock();
  const mount = Promise.withResolvers<Workspace>();
  const opened = Promise.withResolvers<{ groupId: string; generation: number }>();
  const openedBoth = Promise.withResolvers<void>();
  const continueOpen = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<string>();
  const operations: Promise<unknown>[] = [];
  const openCalls: { groupId: string; generation: number }[] = [];
  const releaseCalls: string[] = [];
  const provider: Workspace = {
    async status() {
      return { instance: 'preparation-provider', backend: workspaceBackend!, epoch: lease.runEpoch, pid: process.pid,
        mountRoot: root, rootIdentity: 'preparation-provider:mount', views: {} };
    },
    async openView(groupId, generation) {
      const call = { groupId, generation };
      openCalls.push(call);
      opened.resolve(call);
      if (openCalls.length === 2) openedBoth.resolve();
      await continueOpen.promise;
      throw Error('fixture leaves the issued native open result unknown');
    },
    async releaseRestoreView({ group }) {
      releaseCalls.push(group);
      throw Error('An unconfirmed view must not be released');
    },
    async inspect() { throw Error('An unconfirmed view must not be used'); },
    async checkpoint() { throw Error('An unconfirmed view must not be checkpointed'); },
    async capture() { throw Error('An unconfirmed view must not be captured'); },
    async snapshot() { throw Error('An unconfirmed view must not be snapshotted'); },
    async close() {},
  };
  const owner = new WorkspaceOwner(store, root, lease, parent, 'Main', audit, clock);
  owner.ensureProvider = () => mount.promise;
  function observe(request: NativeTask, requestId: string, id: string, run = () => finish.promise, coordinator = owner) {
    const actual = manager.register('task', request.name, run,
      { id, ownerId: parent, agentId: request.member, toolCallId: request.callId });
    expect(actual).toBe(id);
    const job = manager.getJob(id)!;
    coordinator.observeExpertJob(requestId, job);
    return { job, key: { id: job.id, generation: job.generation, ownerId: parent } };
  }
  function prepare(request: NativeTask, requestId: string, signal?: AbortSignal, coordinator = owner) {
    const operation = coordinator.prepareExpert({ ...request, requestId, signal }).then(
      value => ({ value }), error => ({ error }));
    operations.push(operation);
    return operation;
  }
  function row(requestId: string) {
    return projectPreparations(store.view(), 'active').items.find(item => item.id === requestId)!;
  }
  return { root, store, lease, manager, audit, clock, mount, opened, openedBoth, continueOpen, finish, operations, openCalls, releaseCalls,
    provider, owner, observe, prepare, row };
}

test('failed native session disposal retains the coordinator lease and explains the blocked shutdown', async () => {
  await withPreparation(async f => {
    await expect(f.owner.drain(undefined, async () => { throw new Error('Native kernel cleanup failed'); }))
      .rejects.toThrow(/native session resources did not release.*Native kernel cleanup failed/);
    expect(f.store.view().workspace).toMatchObject({
      coordinator: { session: f.lease.session },
      cleanupProgress: { stage: 'blocked', blockers: expect.arrayContaining([expect.objectContaining({ resource: 'native-resources' })]) },
    });
  });
});

test('adoption binds the job to a streamed preparation without reopening its view or losing cancellation', async () => {
  await withPreparation(async f => {
    const request = task('Streamed', 'streamed-call', 1);
    const abort = new AbortController();
    let id = '';
    const preparing = f.owner.prepareExpert({ ...request, signal: abort.signal, onPrepared: value => { id = value; } })
      .then(() => undefined, error => error);
    f.operations.push(preparing);
    f.mount.resolve(f.provider);
    await f.opened.promise;
    const stage = f.row(id).stage;
    const { job } = f.observe(request, id, 'adopted');
    expect(f.row(id)).toMatchObject({ stage, native: { id: job.id, generation: job.generation } });
    abort.abort();
    expect(await preparing).toBeInstanceOf(Error);
    expect(f.row(id).cancelRequestedAt).toBeDefined();
    expect(f.openCalls).toHaveLength(1);
  });
});

test('an accepted short name cannot start a concurrent preparation under a different allocated native member', async () => {
  await withPreparation(async f => {
    const original = task('Writer2', 'original-request');
    const id = f.owner.requestExpert(original);
    const duplicate = { ...task('Writer2', 'another-request'), member: `${parent}.Writer3` };
    expect(() => f.owner.requestExpert(duplicate)).toThrow(/Writer2 already has a live preparation/);
    f.owner.observeExpertJob(id, undefined);
    const after = f.owner.requestExpert(duplicate);
    expect(after).not.toBe(id);
    f.owner.observeExpertJob(after, undefined);
  });
});

test('native preparation uses monotone inactivity, resets only on real progress, and reports a bounded block without cancelling', async () => {
  await withPreparation(async f => {
    const updates: string[] = [];
    const request = { ...task('First', 'clock-boundary'), reportPreparation: (text: string) => { updates.push(text); } };
    const id = f.owner.requestExpert(request);
    expect(f.row(id)).toMatchObject({ phase: 'requested' });
    expect(f.row(id).native).toBeUndefined();
    const { job } = f.observe(request, id, 'clock-job');
    expect(f.row(id)).toMatchObject({ phase: 'preparing', native: { id: job.id, generation: job.generation, status: 'running' } });
    expect(executions(f.store.view())).toEqual([]);
    const pending = f.prepare(request, id, job.abortController.signal);

    f.clock.advance(4_999);
    f.clock.jumpWall(60_000);
    expect(f.row(id).noticeAt).toBeUndefined();
    f.clock.advance(1);
    expect(f.row(id)).toMatchObject({ noticeAt: expect.any(Number), waitMs: 5_000 });
    expect(updates).toHaveLength(1);
    expect(updates[0]).toContain(`request ${id}`);
    f.clock.advance(24_999);
    expect(f.row(id).blocker).toBeUndefined();
    f.clock.advance(1);
    const stalledStartup = f.row(id);
    expect(stalledStartup.blocker?.reason).toContain('30 seconds');
    expect(stalledStartup.waitMs).toBe(30_000);
    expect(updates).toHaveLength(2);
    expect(updates[1]).toContain(`request ${id}`);
    expect(job.abortController.signal.aborted).toBe(false);
    f.mount.resolve(f.provider);
    await f.opened.promise;
    expect(f.row(id).noticeAt).toBeUndefined();
    expect(f.row(id).blocker).toBeUndefined();
    expect(f.row(id).progressAt).toBeGreaterThanOrEqual(stalledStartup.progressAt);

    f.clock.advance(4_999);
    f.clock.jumpWall(-180_000);
    expect(f.row(id).noticeAt).toBeUndefined();
    f.clock.advance(1);
    expect(f.row(id)).toMatchObject({ noticeAt: expect.any(Number), waitMs: 35_000 });
    f.clock.advance(24_999);
    expect(f.row(id).blocker).toBeUndefined();
    expect(updates).toHaveLength(3);
    f.clock.advance(1);
    const blocked = f.row(id);
    expect(blocked.waitMs).toBe(60_000);
    expect(blocked.blocker!.at).toBeLessThan(blocked.requestedAt);
    expect(updates).toHaveLength(4);
    expect(updates[3]).toContain(`request ${id}`);
    expect(updates[3]).toMatch(/blocked|30 seconds/i);
    expect(blocked.events?.map(event => event.kind)).toEqual(['waiting', 'blocked', 'waiting', 'blocked']);
    expect(blocked.blocker).toMatchObject({ reason: expect.any(String), next: expect.any(String), at: expect.any(Number) });
    expect(blocked.native).toMatchObject({ id: job.id, generation: job.generation, status: 'running' });
    expect(job.abortController.signal.aborted).toBe(false);
    expect(executions(f.store.view())).toEqual([]);
    expect(f.store.view().workspace?.coordinator?.session).toBe(f.lease.session);
    f.continueOpen.resolve();
    const rejected = await pending;
    expect(rejected).toHaveProperty('error.message', 'fixture leaves the issued native open result unknown');
  });
});

test('preparations in different groups cannot cancel or release one another’s native open', async () => {
  await withPreparation(async f => {
    f.store.mutate(board => {
      createPlanGroup(board, 'SourceBranch', { memberNames: ['First'] });
      createPlanGroup(board, 'ReviewBranch', { memberNames: ['Second'] });
    }, f.owner.lease);
    const first = task('First', 'shared-native-call');
    const second = task('Second', first.callId, 1);
    const firstId = f.owner.requestExpert(first);
    const secondId = f.owner.requestExpert(second);
    expect(f.row(firstId).phase).toBe('requested');
    expect(f.row(secondId).phase).toBe('requested');
    const a = f.observe(first, firstId, 'first-job');
    const b = f.observe(second, secondId, 'second-job');
    const firstPending = f.prepare(first, firstId, a.job.abortController.signal);
    const secondPending = f.prepare(second, secondId, b.job.abortController.signal);
    f.mount.resolve(f.provider);
    await f.openedBoth.promise;
    expect(f.openCalls.map(({ groupId }) => groupId).sort()).toEqual([f.row(firstId).group!, f.row(secondId).group!].sort());
    expect(f.row(firstId).group).not.toBe(f.row(secondId).group);
    expect(f.row(firstId)).toMatchObject({ phase: 'preparing', native: { id: a.job.id, generation: a.job.generation } });
    expect(f.row(secondId)).toMatchObject({ phase: 'preparing', native: { id: b.job.id, generation: b.job.generation } });
    expect(executions(f.store.view())).toEqual([]);

    expect(f.owner.requestJobCancellation(a.key)).toBe(true);
    expect(f.manager.cancel(a.job.id, { ownerId: parent })).toBe(true);
    const firstRejected = await firstPending;
    expect(firstRejected).toHaveProperty('error.message', `Native preparation ${firstId} was cancelled.`);
    expect(f.row(firstId).admittedAt).toBeUndefined();
    expect(f.row(secondId).phase).toBe('preparing');
    expect(b.job.abortController.signal.aborted).toBe(false);
    expect(f.owner.requestJobCancellation(b.key)).toBe(true);
    expect(f.manager.cancel(b.job.id, { ownerId: parent })).toBe(true);
    const secondRejected = await secondPending;
    expect(secondRejected).toHaveProperty('error.message', `Native preparation ${secondId} was cancelled.`);
    expect(f.row(secondId)).toMatchObject({ phase: 'cleaning', outstanding: expect.arrayContaining(['group-restore']) });
    expect(projectPreparations(f.store.view(), 'active').counts).toEqual({ preparing: 0, admitted: 0, cancelPending: 2, cleaning: 0 });
    f.finish.resolve('native job bodies exited while their separate native opens remain unresolved');
    await Promise.all([a.job.promise, b.job.promise]);
    const last = f.row(secondId);
    expect(last.native).toMatchObject({ status: 'cancelled', endTime: expect.any(Number) });
    expect(last).toMatchObject({ phase: 'cleaning', outstanding: expect.arrayContaining(['group-restore']) });
    const terminal = projectPreparations(f.store.view(), 'active').counts;
    expect(terminal.cancelPending).toBe(0);
    expect(terminal.cleaning).toBeGreaterThan(0);
    expect(executions(f.store.view())).toEqual([]);
    expect(f.openCalls).toHaveLength(2);
    f.continueOpen.resolve();
    await expect(f.owner.drain({ getAsyncJobSnapshot: () => null } as unknown as ExtensionContext))
      .rejects.toThrow(/checkpoint fence remains unresolved/i);
    expect(f.row(firstId)).toMatchObject({ phase: 'cleaning', outstanding: ['checkpoint'] });
    expect(f.row(secondId)).toMatchObject({ phase: 'cleaning', outstanding: ['checkpoint'] });
    expect(f.releaseCalls).toEqual([]);
  });
});

test('cross-connection stop wakes and cancels the original native preparation without opening its view', async () => {
  await withPreparation(async f => {
    const request = task('First', 'feedback-while-awaiting-provider');
    const id = f.owner.requestExpert(request);
    const { job } = f.observe(request, id, 'waiting-provider-job');
    const cancelled = Promise.withResolvers<void>();
    job.abortController.signal.addEventListener('abort', () => cancelled.resolve(), { once: true });
    const prepared = f.prepare(request, id, job.abortController.signal);
    const delivered = Promise.withResolvers<number>();
    const ctx = { getAsyncJobSnapshot: () => null } as unknown as ExtensionContext;
    f.owner.observe(ctx, record => delivered.resolve(record.feedbackId));
    const main = openWorkspaceStore(f.root, f.lease.goalId);
    try {
      const feedback = main.mutate(board => receiveFeedback(board, { intent: 'stop', text: 'Stop waiting for the shared view' }));
      expect(await delivered.promise).toBe(feedback.feedbackId);
      await cancelled.promise;
      expect(await prepared).toHaveProperty('error.message', `Native preparation ${id} was cancelled.`);
      expect(f.row(id)).toMatchObject({ phase: 'cleaning', native: { status: 'cancelled' } });
      expect(executions(f.store.view())).toEqual([]);
    } finally {
      main.close();
      f.mount.resolve(f.provider);
      f.finish.resolve('original job drained');
      await job.promise;
      await f.owner.drain(ctx);
    }
    expect(f.row(id)).toMatchObject({ phase: 'settled', outstanding: [], native: { status: 'cancelled', endTime: expect.any(Number) } });
    expect(f.openCalls).toEqual([]);
  });
});

test('an idle owner cannot keep scheduling after a different connection takes the next epoch', async () => {
  await withPreparation(async f => {
    const feedback: number[] = [];
    const ctx = { getAsyncJobSnapshot: () => null } as unknown as ExtensionContext;
    f.owner.observe(ctx, record => { feedback.push(record.feedbackId); });
    await new Promise<void>(resolve => setImmediate(resolve));
    const successor = openWorkspaceStore(f.root, f.lease.goalId);
    const takenOver = Promise.withResolvers<void>();
    const unwatch = successor.watchSignals(signal => {
      if (signal.goalId === f.lease.goalId && signal.runEpoch > f.lease.runEpoch && signal.type === 'authority') takenOver.resolve();
    });
    try {
      successor.releaseCoordinator(f.lease);
      const next = successor.claimCoordinator('owning-successor');
      successor.mutate(board => { receiveFeedback(board, { text: 'Successor-only direction' }); }, next);
      await takenOver.promise;
      let invoked = false;
      let rejection: unknown;
      try { await f.owner.runTool(async () => { invoked = true; }); }
      catch (error) { rejection = error; }
      expect(invoked).toBe(false);
      expect(rejection).toHaveProperty('message', expect.stringMatching(/no longer owns its lease/));
      expect(feedback).toEqual([]);
      expect(successor.view().workspace?.coordinator?.session).toBe(next.session);
      successor.releaseCoordinator(next);
    } finally { unwatch(); successor.close(); }
  });
});

test('a timed-out preparation stops advising cancellation once terminal and settles only after restore work drains', async () => {
  await withPreparation(async f => {
    const pendingStatus = Promise.withResolvers<void>();
    const releaseStatus = Promise.withResolvers<void>();
    f.provider.status = async () => {
      pendingStatus.resolve();
      await releaseStatus.promise;
      throw Error('provider status rejected before a native open was issued');
    };
    try {
      const request = task('First', 'cancel-timeout');
      const id = f.owner.requestExpert(request);
      const { job, key } = f.observe(request, id, 'cancel-timeout-job');
      const prepare = f.prepare(request, id, job.abortController.signal);
      f.mount.resolve(f.provider);
      await pendingStatus.promise;
      f.clock.advance(30_000);
      expect(f.row(id)).toMatchObject({ waitMs: 30_000, next: expect.stringMatching(/cancel/i) });

      expect(f.owner.requestJobCancellation(key)).toBe(true);
      expect(f.manager.cancel(job.id, { ownerId: parent })).toBe(true);
      const cancelled = await prepare;
      expect(cancelled).toHaveProperty('error.message', `Native preparation ${id} was cancelled.`);
      expect(f.row(id).next).toMatch(/native job.*terminal/i);
      expect(projectPreparations(f.store.view(), 'active').counts.cancelPending).toBe(1);

      f.finish.resolve('native job terminated but provider status remains outstanding');
      await job.promise;
      const projection = projectPreparations(f.store.view(), 'active');
      const draining = f.row(id);
      expect(draining).toMatchObject({ phase: 'cleaning', native: { status: 'cancelled', endTime: expect.any(Number) },
        outstanding: expect.arrayContaining(['group-restore']) });
      expect(draining.next).toMatch(/resources.*drain/i);
      expect(draining.next).not.toMatch(/\bmay cancel\b/i);
      expect(projection.blockers).toEqual([]);
      expect(projection.counts).toMatchObject({ cancelPending: 0, cleaning: 1 });

      releaseStatus.resolve();
      await f.owner.drain({ getAsyncJobSnapshot: () => undefined } as unknown as ExtensionContext);
      const settled = f.row(id);
      expect(settled).toMatchObject({ phase: 'settled', outstanding: [], next: expect.stringMatching(/no preparation work remains/i) });
      expect(settled.events?.map(event => event.kind)).toEqual(['waiting', 'blocked']);
      expect(f.openCalls).toEqual([]);
    } finally { releaseStatus.resolve(); }
  });
});

test('reopening a stopped coordinator before reconcile reports accepted preparation as historical evidence, not active work', async () => {
  await withPreparation(async f => {
    f.store.releaseCoordinator(f.lease);
    const command = Bun.spawnSync([process.execPath, '--no-env-file', '--no-install', '-e', `
      import { AsyncJobManager } from '@oh-my-pi/pi-coding-agent/async/job-manager';
      import { WorkspaceOwner } from ${JSON.stringify(import.meta.resolve('../src/host/dispatch.ts'))};
      import { NativeJobAudit } from ${JSON.stringify(import.meta.resolve('../src/host/jobs.ts'))};
      import { openWorkspaceStore } from ${JSON.stringify(import.meta.resolve('../src/storage/workspace-store.ts'))};
      const root = ${JSON.stringify(f.root)}, parent = ${JSON.stringify(parent)};
      const store = openWorkspaceStore(root, ${JSON.stringify(f.lease.goalId)});
      const lease = store.claimCoordinator('crashed-coordinator', board => { board.workspace.coordinatorMember = parent; });
      const jobs = new AsyncJobManager({});
      const owner = new WorkspaceOwner(store, root, lease, parent, 'Main', new NativeJobAudit(jobs, parent));
      const request = { name: 'First', member: parent + '.First', role: 'task', callId: 'crash-before-admission', itemIndex: 0, assignment: 'Investigate' };
      const preparation = owner.requestExpert(request);
      const id = jobs.register('task', 'First', () => Promise.withResolvers().promise, {
        id: 'crash-fixture-job', ownerId: parent, agentId: request.member, toolCallId: request.callId,
      });
      owner.observeExpertJob(preparation, jobs.getJob(id));
      // Exit without draining or releasing the recorded coordinator.
      process.exit(91);
    `]);
    expect(command.exitCode, command.stderr.toString()).toBe(91);
    const reopened = openWorkspaceStore(f.root, f.lease.goalId);
    try {
      const before = reopened.view();
      expect(epochRecoveryStatus(reopened)?.owner).toMatchObject({ state: 'stopped', retained: true });
      expect(before.workspace?.recovery).toBeUndefined();
      expect(before.workspace?.coordinator?.session).toBe('crashed-coordinator');
      expect(executions(before)).toEqual([]);
      const projection = projectPreparations(before, preparationOwnerState(before));
      expect(projection.counts).toEqual({ preparing: 0, admitted: 0, cancelPending: 0, cleaning: 0 });
      expect(projection.blockers).toHaveLength(1);
      expect(projection.items).toEqual([expect.objectContaining({
        phase: 'preparing', needsVerification: true, next: expect.stringMatching(/reconcile status/i),
        native: expect.objectContaining({ id: 'crash-fixture-job', status: 'running' }),
      })]);
      expect(projection.items[0]?.admittedAt).toBeUndefined();
      expect(reopened.view()).toEqual(before);
    } finally { reopened.close(); }
  });
});

test('cancelling before the first native view request does not issue an open when startup returns', async () => {
  await withPreparation(async f => {
    const request = task('First', 'cancel-before-open');
    const id = f.owner.requestExpert(request);
    const accepted = f.observe(request, id, 'cancel-before-open-job');
    const prepare = f.prepare(request, id, accepted.job.abortController.signal);
    expect(f.owner.requestJobCancellation(accepted.key)).toBe(true);
    expect(f.manager.cancel(accepted.job.id, { ownerId: parent })).toBe(true);
    const rejected = await prepare;
    expect(rejected).toHaveProperty('error.message', `Native preparation ${id} was cancelled.`);
    f.mount.resolve(f.provider);
    f.finish.resolve('native preparation cancelled before provider startup finished');
    await accepted.job.promise;
    expect(f.openCalls).toEqual([]);
    expect(f.row(id)).toMatchObject({ phase: 'settled', native: { status: 'cancelled', endTime: expect.any(Number) }, outstanding: [] });
    expect(executions(f.store.view())).toEqual([]);
  });
});

test.each([false, true])('reusing the native job ID after epoch change=%s rejects stale cancellation and callbacks', async rollover => {
  await withPreparation(async f => {
    const old = task('First', 'original-call');
    const oldId = f.owner.requestExpert(old);
    const prior = f.observe(old, oldId, 'same-job', async () => 'original native result');
    await prior.job.promise;
    expect(f.row(oldId)).toMatchObject({ phase: 'settled', native: { status: 'completed', generation: prior.job.generation } });
    expect(f.owner.requestJobCancellation(prior.key)).toBe(false);
    expect(f.manager.evictCompletedJobs({ ownerId: parent })).toBe(1);

    let coordinator = f.owner;
    if (rollover) {
      f.store.releaseCoordinator(f.lease);
      const nextLease = f.store.claimCoordinator('replacement-coordinator', board => { board.workspace!.coordinatorMember = parent; });
      expect(nextLease.runEpoch).toBeGreaterThan(f.lease.runEpoch);
      coordinator = new WorkspaceOwner(f.store, f.root, nextLease, parent, 'Main', f.audit, f.clock);
      coordinator.ensureProvider = () => f.mount.promise;
    }
    const fresh = task('First', 'replacement-call');
    const freshId = coordinator.requestExpert(fresh);
    const replacement = f.observe(fresh, freshId, prior.job.id, undefined, coordinator);
    const pending = f.prepare(fresh, freshId, replacement.job.abortController.signal, coordinator);
    expect(replacement.job.generation).not.toBe(prior.job.generation);
    expect(f.row(freshId)).toMatchObject({ phase: 'preparing', native: { id: prior.job.id, generation: replacement.job.generation } });
    expect(coordinator.requestJobCancellation(prior.key)).toBe(false);
    const delayed = await f.prepare(old, oldId, prior.job.abortController.signal);
    expect(delayed).toHaveProperty('error.message', rollover ? expect.stringContaining('no longer owns its lease') :
      'The native task no longer belongs to its original request.');
    expect(f.row(freshId)).toMatchObject({ phase: 'preparing', native: { status: 'running', generation: replacement.job.generation } });
    expect(f.row(freshId).cancelRequestedAt).toBeUndefined();
    expect(replacement.job.abortController.signal.aborted).toBe(false);
    expect(executions(f.store.view())).toEqual([]);
    expect(coordinator.requestJobCancellation(replacement.key)).toBe(true);
    expect(f.manager.cancel(replacement.job.id, { ownerId: parent })).toBe(true);
    const rejected = await pending;
    expect(rejected).toHaveProperty('error.message', `Native preparation ${freshId} was cancelled.`);
  });
});
