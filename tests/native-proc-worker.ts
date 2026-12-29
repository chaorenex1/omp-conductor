import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MessageChannel, threadId } from 'node:worker_threads';
import { AsyncJobManager, type AsyncJobManagerApi } from '@oh-my-pi/pi-coding-agent/async/job-manager';
import { Settings } from '@oh-my-pi/pi-coding-agent/config/settings';
import { AgentRegistry } from '@oh-my-pi/pi-coding-agent/registry/agent-registry';
import type { AgentSessionHandle } from '@oh-my-pi/pi-coding-agent/session/agent-session-handle';
import type { SubagentMainApi, SubagentWorkerApi } from '@oh-my-pi/pi-coding-agent/thread/protocol';
import { RpcLink, type RpcFrame, type RpcMethod } from '@oh-my-pi/pi-coding-agent/thread/rpc';
import { asyncJobsThreadService } from '@oh-my-pi/pi-coding-agent/thread/services/async-jobs';
import { WriteTool } from '@oh-my-pi/pi-coding-agent/tools/write';
import type { ToolSession } from '@oh-my-pi/pi-coding-agent/tools/registry';

const ownerId = 'WorkerCancellationFixture';
const otherOwner = 'OtherCancellationFixture';
const sessionManager = { getSessionId: () => 'native-proc-worker-session' };
const actor = { instanceKey: 'native-proc-worker-actor', sessionManager } as unknown as AgentSessionHandle;
interface WorkerStart {
  cwd: string;
  port: MessagePort;
  counter: SharedArrayBuffer;
  id: string;
  otherId: string;
  ownerGeneration: number;
  jobGeneration: number;
  staleGeneration: number;
}
type FixtureMainApi = SubagentMainApi & {
  fixtureManager: RpcMethod<[], AsyncJobManagerApi>;
  fixtureResult: RpcMethod<[number], void>;
  fixtureFailure: RpcMethod<[string], void>;
};
type Frame = { frame: RpcFrame };

async function rootProbe() {
  const cwd = mkdtempSync(join(tmpdir(), 'conductor-proc-worker-'));
  const registry = AgentRegistry.global();
  const ref = registry.register({ id: ownerId, displayName: ownerId, kind: 'sub', parentId: 'Main', session: actor });
  const manager = new AsyncJobManager({});
  const id = manager.register('bash', 'retired task', async () => 'completed', { id: 'reused-task', ownerId });
  const stale = manager.getJob(id)!;
  await stale.promise;
  assert.equal(manager.evictCompletedJobs({ ownerId }), 1);
  const finish = Promise.withResolvers<string>();
  assert.equal(manager.register('bash', 'replacement', () => finish.promise, { id, ownerId }), id);
  const job = manager.getJob(id)!;
  const otherId = manager.register('bash', 'unrelated owner', () => finish.promise, { ownerId: otherOwner });
  const { port1, port2 } = new MessageChannel();
  const counter = new SharedArrayBuffer(4);
  const worker = new Worker(import.meta.url, { preload: [fileURLToPath(new URL('../bin/shared-hooks.ts', import.meta.url))] });
  const result = Promise.withResolvers<number>();
  const link = new RpcLink<FixtureMainApi, SubagentWorkerApi>({
    send: frame => worker.postMessage({ frame }),
    listen(handler) {
      const receive = ({ data }: MessageEvent<Frame>) => handler(data.frame);
      worker.addEventListener('message', receive);
      return () => worker.removeEventListener('message', receive);
    },
  }, { name: 'proc-test-root', syncReplies: { port: port1 as unknown as MessagePort, counter: new Int32Array(counter) } });
  const peer = { threadId: 'w1' as const, link };
  const timeout = setTimeout(() => result.reject(new Error('Native Worker cancellation did not finish')), 6_000);
  worker.addEventListener('error', event => result.reject(event.error ?? new Error(event.message)));
  try {
    asyncJobsThreadService.installMain!(peer);
    link.handle('fixtureManager', () => manager);
    link.handle('fixtureResult', result.resolve);
    link.handle('fixtureFailure', message => result.reject(new Error(message)));
    worker.postMessage({ cwd, port: port2, counter, id, otherId, ownerGeneration: ref.generation,
      jobGeneration: job.generation, staleGeneration: stale.generation }, [port2]);
    const observed = await result.promise;
    assert(observed > 0 && observed !== threadId);
    assert.equal(manager.getJob(id), job);
    assert.equal(job.status, 'cancelled');
    assert.equal(manager.getJob(otherId)?.status, 'running');
    console.log(`Worker ${observed} cancelled its native job; the stale generation and other owner were not cancelled.`);
  } finally {
    clearTimeout(timeout);
    finish.resolve('fixture closed');
    asyncJobsThreadService.onWorkerExit?.(peer, 'fixture finished');
    link.close();
    worker.terminate();
    port1.close();
    registry.unregister(ownerId, ref);
    try { await manager.dispose(); }
    finally { rmSync(cwd, { recursive: true, force: true }); }
  }
}

async function workerProbe({ cwd, port, counter, id, otherId, ownerGeneration, jobGeneration, staleGeneration }: WorkerStart) {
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
    const claim = { ownerId, conductorGeneration: jobGeneration, conductorOwnerGeneration: ownerGeneration };
    assert.equal(manager.cancel(id, { ...claim, conductorGeneration: staleGeneration }), false);
    assert.equal(manager.cancel(id, { ...claim, conductorOwnerGeneration: ownerGeneration + 1 }), false);
    assert.equal(manager.getJob(id)?.status, 'running');
    const write = new WriteTool({ cwd, sessionManager, settings: Settings.isolated(), asyncJobManager: manager,
      getAgentSession: () => actor, getAgentId: () => ownerId } as unknown as ToolSession);
    await assert.rejects(write.execute('other-owner', { path: `proc://${otherId}/kill`, content: '' }), /not found/);
    assert.equal(manager.getJob(otherId)?.status, 'running');
    const result = await write.execute('native-owner', { path: `proc://${id}/kill`, content: '' });
    assert.notEqual(result.isError, true);
    assert.equal(manager.getJob(id)?.status, 'cancelled');
    await link.call('fixtureResult', threadId);
  } catch (error) {
    await link.call('fixtureFailure', error instanceof Error ? error.stack ?? error.message : String(error));
  } finally {
    link.close();
    port.close();
  }
}

if (Bun.isMainThread) await rootProbe();
else self.addEventListener('message', ({ data }: MessageEvent<WorkerStart>) => { void workerProbe(data); }, { once: true });
