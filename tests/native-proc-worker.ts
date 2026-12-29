import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MessageChannel, threadId } from 'node:worker_threads';
import type { AgentTool } from '@oh-my-pi/pi-agent-core';
import { AsyncJobManager, type AsyncJobManagerApi } from '@oh-my-pi/pi-coding-agent/async/job-manager';
import { Settings } from '@oh-my-pi/pi-coding-agent/config/settings';
import { AgentRegistry } from '@oh-my-pi/pi-coding-agent/registry/agent-registry';
import type { ToolSession } from '@oh-my-pi/pi-coding-agent/sdk';
import type { AgentSessionHandle } from '@oh-my-pi/pi-coding-agent/session/agent-session-handle';
import type { SubagentMainApi, SubagentWorkerApi } from '@oh-my-pi/pi-coding-agent/thread/protocol';
import { RpcLink, type RpcFrame, type RpcMethod } from '@oh-my-pi/pi-coding-agent/thread/rpc';
import { asyncJobsThreadService } from '@oh-my-pi/pi-coding-agent/thread/services/async-jobs';
import { WriteTool } from '@oh-my-pi/pi-coding-agent/tools/write';
import { exactNativeJob, guardTool, installToolGate, withNativeJobCancellation } from '../src/host/boundary.ts';
import { NativeJobAudit, operationJobResult } from '../src/host/jobs.ts';
import { jobCancellationTarget } from '../src/host/policy.ts';

const ownerId = 'WorkerCancellationFixture';
const auditOwner = 'WorkerLifecycleFixture';
const auditJobId = 'reused-nested-job';
const serial = 'native-proc-worker-session';
const instanceKey = 'native-proc-worker-actor';
type ReusedJob = { id: string; staleGeneration: number; currentGeneration: number };
const identity = { id: ownerId, name: 'task', kind: 'sub', depth: 1, parentId: 'Main' } as const;
const sessionManager = { getSessionId: () => serial };
const actor = { instanceKey, sessionManager } as unknown as AgentSessionHandle;

type CancellationSnapshot = { id: string; status: string; settledAtMs?: number };
type WorkerEvidence = {
  thread: number;
  pid: number;
  jobGeneration: number;
  ownerGeneration: number;
  wrongJob: boolean;
  wrongOwner: boolean;
  afterRejected: string | undefined;
  receipts: { cancelled: unknown; snapshot?: CancellationSnapshot; nativeStatus: unknown; endTime?: number; touchesNoFiles?: boolean }[];
  rejectedReuse: boolean;
  cancelledReuse: boolean;
  refusedBareReuse: boolean;
};
type FixtureMainApi = SubagentMainApi & {
  fixtureManager: RpcMethod<[], AsyncJobManagerApi>;
  fixtureResult: RpcMethod<[WorkerEvidence], void>;
  finishCancelledBody: RpcMethod<[], void>;
  raceLifecycle: RpcMethod<[], ReusedJob>;
  fixtureFailure: RpcMethod<[message: string], void>;
};
interface WorkerStart {
  cwd: string;
  port: MessagePort;
  counter: SharedArrayBuffer;
  auditGate: SharedArrayBuffer;
  id: string;
  jobGeneration: number;
  ownerGeneration: number;
  naturalId: string;
  reuse: ReusedJob;
}
type Frame = { frame: RpcFrame };

async function reuseJob(jobs: AsyncJobManager, id: string): Promise<ReusedJob> {
  const firstId = jobs.register('task', 'retired original task', async () => 'original task finished', { id, ownerId });
  const original = jobs.getJob(firstId)!;
  await original.promise;
  assert.equal(jobs.evictCompletedJobs({ ownerId }), 1);
  const second = jobs.register('task', 'native wake reuses preferred job ID', ({ signal }) => {
    const stop = Promise.withResolvers<string>();
    signal.addEventListener('abort', () => stop.resolve('reused task was stopped'), { once: true });
    return stop.promise;
  }, { id, ownerId });
  assert.equal(second, firstId);
  const current = jobs.getJob(second)!;
  assert.notEqual(current.generation, original.generation);
  return { id, staleGeneration: original.generation, currentGeneration: current.generation };
}

async function rootProbe() {
  const registry = AgentRegistry.global();
  const ref = registry.register({ id: ownerId, displayName: ownerId, kind: 'sub', parentId: 'Main', session: actor });
  const jobs = new AsyncJobManager({});
  const direct = await reuseJob(jobs, 'reused-root-wake');
  const rootClaim = { ownerId, conductorOwnerGeneration: ref.generation };
  const staleClaim = { ...rootClaim, conductorGeneration: direct.staleGeneration };
  const currentClaim = { ...rootClaim, conductorGeneration: direct.currentGeneration };
  assert.equal(jobs.cancel(direct.id, staleClaim), false);
  assert.equal(jobs.getJob(direct.id)?.status, 'running');
  assert.equal(exactNativeJob(jobs, direct.id, ownerId, ref.generation), undefined, 'Bare lookup must not pick a reused ID');
  assert.equal(jobs.cancel(direct.id, currentClaim), true);
  await jobs.getJob(direct.id)!.promise;
  const reuse = await reuseJob(jobs, 'reused-worker-wake');
  const releaseBody = Promise.withResolvers<void>();
  const id = jobs.register('bash', 'root-owned disposable test job', async ({ signal }) => {
    await releaseBody.promise;
    assert(signal.aborted);
    return 'native root job observed cancellation';
  }, { ownerId });
  const original = jobs.getJob(id)!;
  const naturalId = jobs.register('bash', 'naturally finished', async () => 'natural result', { ownerId });
  await jobs.getJob(naturalId)!.promise;
  const cwd = mkdtempSync(join(tmpdir(), 'conductor-proc-worker-'));
  const { port1, port2 } = new MessageChannel();
  const counter = new SharedArrayBuffer(4);
  const auditGate = new SharedArrayBuffer(4);
  const releaseAuditJob = Promise.withResolvers<string>();
  const worker = new Worker(import.meta.url, { preload: [fileURLToPath(new URL('../bin/shared-hooks.ts', import.meta.url))] });
  const result = Promise.withResolvers<WorkerEvidence>();
  const link = new RpcLink<FixtureMainApi, SubagentWorkerApi>({
    send: frame => worker.postMessage({ frame }),
    listen(handler) {
      const receive = ({ data }: MessageEvent<Frame>) => handler(data.frame);
      worker.addEventListener('message', receive);
      return () => worker.removeEventListener('message', receive);
    },
  }, { name: 'proc-test-root', syncReplies: { port: port1 as unknown as MessagePort, counter: new Int32Array(counter) } });
  const peer = { threadId: 'w1' as const, link };
  const timeout = setTimeout(() => result.reject(new Error('Timed out awaiting the native Worker cancellation result')), 7_000);
  worker.addEventListener('error', event => result.reject(event.error ?? new Error(event.message)));
  try {
    asyncJobsThreadService.installMain!(peer);
    link.handle('fixtureManager', () => jobs);
    link.handle('finishCancelledBody', async () => {
      assert.equal(original.status, 'cancelled');
      assert.equal(original.endTime, undefined);
      releaseBody.resolve();
      await original.promise;
    });
    link.handle('raceLifecycle', async () => {
      const gate = new Int32Array(auditGate);
      try {
        jobs.register('extension', 'Unrelated owner operation', async () => 'unrelated', {
          ownerId, toolCallId: 'nested-audit-call',
        });
        const id = jobs.register('extension', 'Original nested operation', async () => 'original', {
          id: auditJobId, ownerId: auditOwner, toolCallId: 'nested-audit-call',
        });
        const original = jobs.getJob(id)!;
        await original.promise;
        assert.equal(jobs.evictCompletedJobs({ ownerId: auditOwner }), 1);
        assert.equal(jobs.getJob(id), undefined);
        const next = jobs.register('extension', 'Independent replacement', () => releaseAuditJob.promise, {
          id, ownerId: auditOwner, toolCallId: 'replacement-audit-call',
        });
        assert.equal(next, id);
        return { id, staleGeneration: original.generation, currentGeneration: jobs.getJob(next)!.generation };
      } finally {
        Atomics.store(gate, 0, 1);
        Atomics.notify(gate, 0);
      }
    });
    link.handle('fixtureResult', result.resolve);
    link.handle('fixtureFailure', message => { result.reject(new Error(message)); });
    worker.postMessage({ cwd, port: port2, counter, auditGate, id, jobGeneration: original.generation, ownerGeneration: ref.generation, naturalId, reuse },
      [port2]);
    const observed = await result.promise;
    assert(observed.thread > 0 && observed.thread !== threadId);
    assert.equal(observed.pid, process.pid);
    assert.equal(observed.jobGeneration, original.generation);
    assert.equal(observed.ownerGeneration, ref.generation);
    assert.equal(observed.wrongJob, false);
    assert.equal(observed.wrongOwner, false);
    assert.equal(observed.afterRejected, 'running');
    assert.equal(observed.rejectedReuse, true);
    assert.equal(observed.cancelledReuse, true);
    assert.equal(observed.refusedBareReuse, true);
    const replacement = jobs.getJob(reuse.id)!;
    await replacement.promise;
    assert.equal(replacement.generation, reuse.currentGeneration);
    assert.equal(replacement.status, 'cancelled');
    assert.equal(observed.receipts.length, 4);
    for (const receipt of observed.receipts) assert.equal(receipt.touchesNoFiles, true);
    for (const pending of observed.receipts.slice(0, 2)) {
      assert.deepEqual(pending.cancelled, [{ id, status: 'cancel_requested' }]);
      assert.equal(pending.nativeStatus, 'cancelled');
      assert.equal(pending.endTime, undefined);
      assert.equal(pending.snapshot?.id, id);
      assert.equal(pending.snapshot?.status, 'cancelled');
      assert.equal(pending.snapshot?.settledAtMs, undefined);
    }
    const [terminal, natural] = observed.receipts.slice(2);
    assert.deepEqual(terminal?.cancelled, [{ id, status: 'already_completed' }]);
    assert.equal(terminal?.nativeStatus, 'cancelled');
    assert(Number.isFinite(terminal?.endTime));
    assert.equal(terminal?.snapshot?.id, id);
    assert.equal(terminal?.snapshot?.status, 'cancelled');
    assert.equal(terminal?.snapshot?.settledAtMs, terminal?.endTime);
    assert.deepEqual(natural?.cancelled, [{ id: naturalId, status: 'already_completed' }]);
    assert.equal(natural?.nativeStatus, 'completed');
    assert(Number.isFinite(natural?.endTime));
    assert.equal(natural?.snapshot?.id, naturalId);
    assert.equal(natural?.snapshot?.status, 'completed');
    assert.equal(natural?.snapshot?.settledAtMs, natural?.endTime);
    await original.promise;
    assert.equal(jobs.getJob(id), original);
    assert.equal(original.status, 'cancelled');
    assert(Number.isFinite(original.endTime));
    assert.equal(original.resultText, 'native root job observed cancellation');
    console.log(`Worker ${observed.thread} cancelled root job ${id} generation ${original.generation} under owner generation ${ref.generation}`);
  } finally {
    clearTimeout(timeout);
    releaseBody.resolve();
    releaseAuditJob.resolve('fixture cleanup');
    asyncJobsThreadService.onWorkerExit?.(peer, 'fixture finished');
    link.close();
    worker.terminate();
    port1.close();
    registry.unregister(ownerId, ref);
    try { await jobs.dispose(); }
    finally { rmSync(cwd, { recursive: true, force: true }); }
  }
}

async function workerProbe({ cwd, port, counter, auditGate, id, jobGeneration, ownerGeneration, naturalId, reuse }: WorkerStart) {
  assert(!Bun.isMainThread && threadId > 0);
  const link = new RpcLink<SubagentWorkerApi, FixtureMainApi>({
    send: frame => self.postMessage({ frame }),
    listen(handler) {
      const receive = ({ data }: MessageEvent<Frame>) => handler(data.frame);
      self.addEventListener('message', receive);
      return () => self.removeEventListener('message', receive);
    },
  }, { name: 'proc-test-worker', sync: { port, counter: new Int32Array(counter) } });
  try {
    asyncJobsThreadService.installWorker!(link);
    const manager = await link.call('fixtureManager');
    const audit = new NativeJobAudit(manager, auditOwner);
    try {
      const mark = audit.mark();
      audit.bindNestedCall('outer-audit-call', 'nested-audit-call');
      const generations = new Set<number>();
      const reused = Promise.withResolvers<void>();
      audit.onChange(fact => {
        if (fact.id === auditJobId) generations.add(fact.generation);
        if (generations.size === 2) reused.resolve();
      });
      const race = link.call('raceLifecycle');
      // Block the Worker event loop until the root has evicted the original
      // native row and registered the replacement; a late read cannot prove it.
      assert.notEqual(Atomics.wait(new Int32Array(auditGate), 0, 0, 3_000), 'timed-out');
      const original = await race;
      assert.equal(manager.getJob(auditJobId)?.generation, original.currentGeneration);
      assert.equal(manager.getJob(auditJobId)?.status, 'running');
      await reused.promise;
      const evidence = audit.operationEvidence('outer-audit-call', { ids: [], foregroundSuccess: true }, { after: mark });
      assert.deepEqual(evidence.ids, [original.id]);
      assert.deepEqual(evidence.generations, { [original.id]: original.staleGeneration });
      assert.equal(evidence.terminal?.[0]?.owner, auditOwner);
      assert.equal(operationJobResult(evidence), true);
      assert.equal(audit.settledGeneration(original.id, original.currentGeneration), false);
    } finally { audit.close(); }
    const claim = { ownerId, conductorGeneration: jobGeneration, conductorOwnerGeneration: ownerGeneration };
    const wrongJobClaim = { ...claim, conductorGeneration: jobGeneration + 1 };
    const wrongOwnerClaim = { ...claim, conductorOwnerGeneration: ownerGeneration + 1 };
    const wrongJob = manager.cancel(id, wrongJobClaim);
    const wrongOwner = manager.cancel(id, wrongOwnerClaim);
    const afterRejected = manager.getJob(id)?.status;
    const staleWake = { ...claim, conductorGeneration: reuse.staleGeneration };
    const currentWake = { ...claim, conductorGeneration: reuse.currentGeneration };
    const refusedBareReuse = exactNativeJob(manager, reuse.id, ownerId, ownerGeneration) === undefined;
    const rejectedReuse = !manager.cancel(reuse.id, staleWake);
    assert.equal(manager.getJob(reuse.id)?.status, 'running');
    const cancelledReuse = manager.cancel(reuse.id, currentWake);
    // The caller fixture carries the root's registered generation. The actual root registry,
    // not this minimal session view, supplies the cancellation compare-and-swap authority.
    const session = { cwd, sessionManager, settings: Settings.isolated(), asyncJobManager: manager,
      agentRegistry: { get: (name: string) => name === ownerId ? { session: actor, generation: ownerGeneration, status: 'running' } : undefined },
      getAgentSession: () => actor, getAgentId: () => ownerId,
    } as unknown as ToolSession;
    const removeGate = installToolGate(serial, identity, async (_tool, _cwd, execute, args) => {
      const [callId, raw] = args;
      const target = jobCancellationTarget(raw as Record<string, unknown>);
      assert(target);
      const original = exactNativeJob(manager, target.id, ownerId, ownerGeneration);
      assert(original);
      if (target.id === id) assert.equal(original.generation, jobGeneration);
      return withNativeJobCancellation({ ...target, cwd, manager, ownerGeneration, callId, authorize: () => original }, () => execute(...args));
    });
    try {
      const tool = guardTool(new WriteTool(session) as unknown as AgentTool, { sessionId: serial, cwd });
      async function cancel(job: string, request: string) {
        const out = await tool.execute(request, { path: `proc://${job}/kill`, content: '' });
        assert.notEqual(out.isError, true);
        const details = out.details as { proc?: { cancelled?: unknown; jobs?: CancellationSnapshot[] }; touchesNoFiles?: boolean };
        const current = manager.getJob(job);
        return { cancelled: details.proc?.cancelled, snapshot: details.proc?.jobs?.[0], nativeStatus: current?.status, endTime: current?.endTime,
          touchesNoFiles: details.touchesNoFiles };
      }
      const first = await cancel(id, 'worker-proc-first');
      const repeated = await cancel(id, 'worker-proc-repeated');
      await link.call('finishCancelledBody');
      const terminal = await cancel(id, 'worker-proc-terminal');
      const natural = await cancel(naturalId, 'worker-proc-natural');
      await link.call('fixtureResult', { thread: threadId, pid: process.pid, jobGeneration, ownerGeneration, wrongJob, wrongOwner,
        afterRejected, rejectedReuse, cancelledReuse, refusedBareReuse, receipts: [first, repeated, terminal, natural] });
    } finally { removeGate(); }
  } catch (error) {
    await link.call('fixtureFailure', error instanceof Error ? error.stack ?? error.message : String(error));
  } finally {
    link.close();
    port.close();
  }
}

if (Bun.isMainThread) await rootProbe();
else self.addEventListener('message', ({ data }: MessageEvent<WorkerStart>) => { void workerProbe(data); }, { once: true });
