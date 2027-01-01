import { expect, test } from 'bun:test';
import { AsyncResource } from 'node:async_hooks';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import type { AsyncJob } from '@oh-my-pi/pi-coding-agent/async/job-manager';
import type { ExtensionRunner } from '@oh-my-pi/pi-coding-agent/extensibility/extensions/runner';
import type { AgentRef } from '@oh-my-pi/pi-coding-agent/registry/agent-registry';
import type { AgentReviver } from '@oh-my-pi/pi-coding-agent/registry/agent-lifecycle';
import type { AgentSessionHandle } from '@oh-my-pi/pi-coding-agent/session/agent-session-handle';
import { getBundledAgent } from '@oh-my-pi/pi-coding-agent/task/agents';
import type { ExecutorOptions } from '@oh-my-pi/pi-coding-agent/task/executor';
import type { AgentProgress, SingleResult } from '@oh-my-pi/pi-coding-agent/task/task-details';
import { RuntimeAlerts } from '../src/host/runtime-alerts.ts';
import { registerSharedApproval, withSharedApproval } from '../src/host/approval.ts';
import { bindRouteReviver, carryNativeTaskItem, completeRouteStartup, consumeRoute, failRouteStartup, guardRouteStartup,
  identifyNativeTask, prepareNativeTaskJob, registerNativeParent, routeSessionAuthority, routedPrompt, routeSubprocess, routeWorker,
  stageNativeTaskItems, type CoordinatorRoute, type ExpertRoute, type NativeTask } from '../src/host/route.ts';

function parent(id: string, depth: number, cwd: string, sid: string): ExtensionContext {
  return { agent: { id, depth, kind: depth ? 'sub' : 'main', name: 'task' }, cwd,
    sessionManager: { getSessionId: () => sid } } as ExtensionContext;
}

function coordinator(ctx: ExtensionContext, task: NativeTask): CoordinatorRoute {
  const parentSid = ctx.sessionManager.getSessionId();
  return { kind: 'coordinator', member: task.member, parent: ctx.agent.id, parentSid, parentCwd: ctx.cwd,
    role: task.role, cwd: `mount/${task.member}`, callId: task.callId, itemIndex: task.itemIndex, goalId: task.member,
    lease: { goalId: task.member, runEpoch: 1, session: parentSid }, rootIdentity: 'root', diskIdentity: task.member,
    generation: 1, provider: task.member };
}

function expert(ctx: ExtensionContext, task: NativeTask): ExpertRoute {
  const parentSid = ctx.sessionManager.getSessionId();
  return { kind: 'expert', projectRoot: 'real', member: task.member, parent: ctx.agent.id, parentSid, parentCwd: ctx.cwd,
    role: task.role, cwd: `mount/${task.member}`, callId: task.callId, itemIndex: task.itemIndex, teamId: 'team', provider: 'fixture',
    attempt: { id: task.member, member: task.member, group: task.member, attemptId: 'expert-attempt', authRev: 1, runEpoch: 1,
      parentSid, state: 'starting', role: task.role, session: ctx.agent.id, phase: 'work', version: 1 } };
}

function child(route: CoordinatorRoute | ExpertRoute, sid = `${route.member}-sid`): ExtensionContext {
  const ctx = parent(route.member, route.kind === 'coordinator' ? 1 : 2, route.cwd, sid);
  return { ...ctx, agent: { ...ctx.agent, parentId: route.parent, name: route.role, kind: 'sub' } };
}

function options(ctx: ExtensionContext, id: string, callId: string, index: number, agent = getBundledAgent('task')!): ExecutorOptions {
  return { id, agent, task: `Native ${id}`, assignment: `Native ${id}`, cwd: ctx.cwd, parentAgentId: ctx.agent.id,
    parentToolCallId: callId, index, taskDepth: ctx.agent.depth, context: '  Native context stays intact  ' } as ExecutorOptions;
}

function identify(ctx: ExtensionContext, opts: ExecutorOptions, item: object) {
  identifyNativeTask(opts, { session: { sessionManager: ctx.sessionManager }, invocationKind: 'task', assignment: opts.task },
    { agent: opts.agent }, item);
}

function stage(ctx: ExtensionContext, opts: ExecutorOptions) {
  const item = { name: opts.id, task: opts.task };
  stageNativeTaskItems(ctx.sessionManager.getSessionId(), opts.parentToolCallId!, [item], [opts], () => opts.task);
  identify(ctx, opts, item);
  return item;
}

if (!Bun.isMainThread) {
  self.onmessage = async ({ data }: MessageEvent<ExecutorOptions>) => {
    try {
      await routeWorker(async request => {
        const { id, cwd } = request.options;
        self.postMessage({ cwd, assignment: request.options.assignment, instructions: routedPrompt(id, cwd) });
        return { id } as SingleResult;
      }, { options: data, chainRoot: undefined });
    } catch (error) { self.postMessage({ error: String(error) }); }
  };
} else {
  test('Main binds the original context and assignment to each final and streamed item across overlapping calls', async () => {
    const main = parent('Main', 0, 'main-dir', 'multi-main');
    const prepared: NativeTask[] = [];
    const registered: string[] = [];
    const stop = registerNativeParent(main, task => {
      prepared.push(task);
      task.onPrepared?.(task.member);
      return { route: coordinator(main, task) };
    }, task => task.member, id => { registered.push(id); });
    const first = options(main, 'Main.Report', 'reused', 0);
    const second = options(main, 'Main.Build', 'reused', 1, getBundledAgent('scout')!);
    const stream = options(main, 'Main.Auto', 'reused', 1);
    const flat = options(main, 'Main.Other', 'flat', 0);
    const items = [{ name: 'Report', task: '  Report only  ' }, { name: 'Build', task: 'Build', agent: 'scout' }];
    const early = { task: '  Write code  ' };
    const direct = { name: 'Other', task: 'Direct request' };
    const context = '  Shared brief\n';
    const run = async (actual: ExecutorOptions) => ({ id: actual.id } as SingleResult);
    try {
      stageNativeTaskItems('multi-main', 'reused', [early], [stream], () => 'formatted', undefined, 1, 'Other batch');
      const adopted = {};
      carryNativeTaskItem(early, adopted);
      stageNativeTaskItems('multi-main', 'reused', items, [first, second], () => 'formatted', undefined, undefined, context);
      stageNativeTaskItems('multi-main', 'flat', [direct], [flat], () => 'formatted');
      prepareNativeTaskJob(items[1]!, second.id)?.(undefined);
      prepareNativeTaskJob(items[1]!, stream.id, adopted)?.({
        ownerId: 'Main', agentId: stream.id, toolCallId: 'reused',
      } as AsyncJob);
      identify(main, first, items[0]!);
      identify(main, second, items[1]!);
      identify(main, stream, early);
      identify(main, flat, direct);
      await Promise.all([second, stream, first, flat].map(opts => routeSubprocess(run, opts)));
      expect(prepared.map(task => [task.itemIndex, task.name, task.generatedName, task.assignment, task.context, task.roleSource?.kind]))
        .toEqual([[1, 'Build', false, 'Build', context, 'agent'], [1, 'Auto', true, '  Write code  ', 'Other batch', 'task'],
          [0, 'Report', false, '  Report only  ', context, 'task'], [0, 'Other', false, 'Direct request', undefined, 'task']]);
      expect(registered).toEqual(['Main.Build', 'Main.Auto']);
    } finally { stop(); }
  });

  test('the dispatching parent observes retries before any output and still receives the original result or error', async () => {
    const lead = parent('Lead', 1, 'team-mainline', 'runtime-parent');
    const notices: string[] = [];
    const stop = registerNativeParent(lead, task => ({ route: expert(lead, task),
      alerts: () => new RuntimeAlerts(text => notices.push(text)) }));
    try {
      const opts = options(lead, 'Lead.ReaderExpert', 'read-call', 0, getBundledAgent('scout')!);
      const frames: AgentProgress[] = [];
      opts.onProgress = row => frames.push(row);
      stage(lead, opts);
      const frame: AgentProgress = { id: opts.id, index: 0, agent: 'scout', agentSource: 'bundled', task: opts.task,
        recentTools: [], recentOutput: [], requests: 1, toolCount: 0, durationMs: 78000, cost: 0, tokens: 0, status: 'running' };
      const result: SingleResult = { ...frame, exitCode: 0, output: 'done', stderr: '', truncated: false };
      expect(await routeSubprocess(async actual => {
        const retry = { attempt: 1, maxAttempts: 10, delayMs: 500, startedAtMs: 10, errorMessage: 'ECONNRESET' };
        actual.onProgress?.({ ...frame, retryState: retry });
        expect(notices).toEqual([expect.stringContaining('retry 1/10: ECONNRESET')]);
        actual.onProgress?.({ ...frame, requests: 2, recentOutput: ['done'] });
        return result;
      }, opts)).toBe(result);
      expect(frames.map(row => row.requests)).toEqual([1, 2]);
      expect(notices[1]).toContain('recovered after 1 retry');
      const broken = options(lead, 'Lead.FailedExpert', 'crash-call', 0);
      stage(lead, broken);
      const crash = new Error('Subagent worker 4 exited mid-run: internal diagnostic');
      await expect(routeSubprocess(async () => { throw crash; }, broken)).rejects.toBe(crash);
      expect(notices[2]).toContain('executor threw: worker exited mid-run');
      expect(notices).toHaveLength(3);
    } finally { stop(); }
  });

  test('a cancelled expert preparation cannot admit a late result or consume another native item', async () => {
    const main = parent('Lead', 1, 'team-mainline', 'parallel');
    const firstStarted = Promise.withResolvers<void>();
    const finishFirst = Promise.withResolvers<void>();
    const requested: NativeTask[] = [];
    const registered: [string, number | undefined][] = [];
    const prepared: NativeTask[] = [];
    const disposed: [string, boolean][] = [];
    const stop = registerNativeParent(main, async task => {
      prepared.push(task);
      if (task.itemIndex === 0) { firstStarted.resolve(); await finishFirst.promise; }
      return { route: expert(main, task), terminal: (_result, invoked) => { disposed.push([task.member, invoked]); } };
    }, task => {
      requested.push(task);
      return `request:${task.member}`;
    }, (id, job) => { registered.push([id, job?.generation]); });
    const cancel = new AbortController();
    const first = { ...options(main, 'Cancelled', 'parallel-call', 0), signal: cancel.signal };
    const second = options(main, 'Live', 'parallel-call', 1);
    const items = [{ name: 'Team A', task: '  Original input A  ' }, { name: 'Team B', task: 'Original input B' }];
    try {
      stageNativeTaskItems('parallel', 'parallel-call', items, [first, second], item => item.task!);
      const params = {};
      carryNativeTaskItem(items[0]!, params);
      prepareNativeTaskJob(params, first.id)?.({ generation: 10 } as AsyncJob);
      prepareNativeTaskJob(items[1]!, second.id)?.({ generation: 11 } as AsyncJob);
      expect(() => identify(main, first, items[1]!)).toThrow('authenticated dispatch');
      identify(main, first, params);
      identify(main, second, items[1]!);
      const runFirst = routeSubprocess(async () => { throw new Error('Cancelled team entered'); }, first);
      const cancelled = runFirst.catch(error => error);
      await firstStarted.promise;
      cancel.abort(new Error('cancel before mount'));
      await routeSubprocess(async actual => {
        expect(actual.cwd).toBe('mount/Live');
        expect(actual.task).toBe(second.task);
        expect(actual.context).toBe(second.context);
        const route = expert(main, prepared[1]!);
        expect(() => consumeRoute({ ...child(route), cwd: main.cwd })).toThrow('Unverified');
        expect(consumeRoute(child(route))).toEqual(route);
        completeRouteStartup(child(route));
        expect(() => consumeRoute(child(route))).toThrow('Unverified');
        return { id: actual.id } as SingleResult;
      }, second);
      finishFirst.resolve();
      expect(await cancelled).toEqual(new Error('cancel before mount'));
      expect(requested.map(task => [task.name, task.member, task.assignment]))
        .toEqual([['Team A', 'Cancelled', '  Original input A  '], ['Team B', 'Live', 'Original input B']]);
      expect(prepared.map(task => [task.name, task.requestId])).toEqual([['Team A', 'request:Cancelled'], ['Team B', 'request:Live']]);
      expect(registered).toEqual([['request:Cancelled', 10], ['request:Live', 11]]);
      expect(disposed).toEqual([['Live', true], ['Cancelled', false]]);
      await expect(routeSubprocess(async () => { throw new Error('Request replayed'); }, second)).rejects.toThrow('authenticated parent');
    } finally { finishFirst.resolve(); stop(); }
  });

  test('a prepared route still needs live parent and mount admission, independent of prompt templates', async () => {
    const main = parent('Main', 0, 'main-dir', 'admission');
    let current = true;
    const stop = registerNativeParent(main, task => ({ route: coordinator(main, task), revalidate() {
      if (!current) throw new Error('mount generation changed');
    } }));
    const outsider = new AsyncResource('outside-route');
    try {
      for (const disposition of ['missing', 'rejected', 'admitted', 'stale'] as const) {
        const opts = options(main, disposition, disposition, 0);
        const token = stage(main, opts);
        expect(() => identify(main, opts, token)).toThrow('authenticated dispatch');
        current = disposition !== 'stale';
        const run = routeSubprocess(async actual => {
          expect(actual.cwd).toBe(`mount/${disposition}`);
          expect(routedPrompt(actual.id, actual.cwd)).toContain('Coordinator');
          if (disposition === 'stale') throw new Error('Stale mount reached the runner');
          const verify = outsider.runInAsyncScope(() => guardRouteStartup(actual.id));
          expect(verify).toBeDefined();
          const ctx = { ...parent(actual.id, 1, actual.cwd, `${actual.id}-sid`),
            agent: { ...parent(actual.id, 1, actual.cwd, '').agent, parentId: 'Main' } };
          if (disposition !== 'missing') consumeRoute(ctx);
          if (disposition === 'rejected') failRouteStartup(ctx, new Error('mount identity changed'));
          if (disposition === 'admitted') completeRouteStartup(ctx);
          const entry = () => verify!(ctx.sessionManager.getSessionId());
          if (disposition === 'admitted') entry();
          else expect(entry).toThrow(disposition === 'rejected' ? 'mount identity changed' : 'did not finish startup');
          return { id: actual.id } as SingleResult;
        }, opts);
        if (disposition === 'stale') await expect(run).rejects.toThrow('mount generation changed');
        else await run;
      }
    } finally { stop(); outsider.emitDestroy(); }
  });

  test('a routed Worker receives the expert cwd; unrelated tasks keep native options', async () => {
    const lead = parent('Lead', 1, 'team-mainline', 'worker-parent');
    const stop = registerNativeParent(lead, task => ({ route: expert(lead, task) }));
    const worker = new Worker(import.meta.url);
    try {
      const opts = options(lead, 'Lead.Expert', 'worker-call', 0, getBundledAgent('scout')!);
      stage(lead, opts);
      await routeSubprocess(async actual => {
        const result = Promise.withResolvers<{ cwd: string; assignment: string; instructions: string }>();
        worker.onmessage = ({ data }) => data.error ? result.reject(new Error(data.error)) : result.resolve(data);
        worker.onerror = event => result.reject(event.error ?? new Error(event.message));
        expect(actual.agent).toBe(opts.agent);
        expect(actual.agent.tools).toContain('read');
        expect(actual.agent.tools).not.toContain('write');
        worker.postMessage({ ...actual, onCleanupDeferred: undefined });
        expect(await result.promise).toMatchObject({ cwd: 'mount/Lead.Expert', assignment: opts.assignment,
          instructions: expect.stringContaining('handoff') });
        return { id: actual.id } as SingleResult;
      }, opts);
      const unrelated = options(parent('Other', 0, 'native cwd', 'unmanaged'), 'Unbound', 'original', 0);
      for (const sessionManager of [{ getSessionId: () => 'unmanaged' }, {}]) {
        identifyNativeTask(unrelated, { session: { sessionManager }, invocationKind: 'eval', assignment: unrelated.task },
          { agent: unrelated.agent });
        await routeSubprocess(async actual => {
          expect(actual).toBe(unrelated);
          return { id: actual.id } as SingleResult;
        }, unrelated);
      }
    } finally { stop(); worker.terminate(); }
  });

  test('warm revival stays bound to the original expert, generation, and session', async () => {
    const lead = parent('Lead', 1, 'team-mainline', 'warm-parent');
    const stop = registerNativeParent(lead, task => ({ route: expert(lead, task) }));
    let mountLive = true;
    const opts = options(lead, 'Lead.Parked', 'warm-call', 0);
    const ref = { id: opts.id, parentId: lead.agent.id, kind: 'sub', generation: 7, status: 'parked', sessionFile: 'original.jsonl' } as AgentRef;
    try {
      stage(lead, opts);
      await routeSubprocess(async actual => {
        const initial = child(consumeRoute({ ...parent(opts.id, 2, actual.cwd, 'Lead.Parked-sid'),
          agent: { ...parent(opts.id, 2, actual.cwd, '').agent, parentId: lead.agent.id } }) as ExpertRoute);
        completeRouteStartup(initial, async () => {
          if (!mountLive) throw new Error('Original mount retired');
        });
        const revive = bindRouteReviver(async () => {
          expect(routeSessionAuthority().resumeSid).toBe(initial.sessionManager.getSessionId());
          expect(() => consumeRoute(child(expert(lead, {
            member: opts.id, assignment: opts.task, name: 'Parked', role: 'task', callId: 'warm-call', itemIndex: 0,
          }), 'replacement-sid'))).toThrow('Unverified');
          consumeRoute(initial);
          completeRouteStartup(initial);
          return { instanceKey: 'reopened-original' } as AgentSessionHandle;
        }, ref, actual);
        expect(revive).not.toBeNull();
        await expect(revive!({ ...ref, generation: ref.generation + 1 })).rejects.toThrow('original admitted expert');
        // Deliver the genuine wake after the original starting context is released.
        return Object.assign({ id: opts.id } as SingleResult, { revive });
      }, opts).then(async result => {
        const { revive } = result as SingleResult & { revive: AgentReviver };
        expect((await revive(ref)).instanceKey).toBe('reopened-original');
        mountLive = false;
        await expect(revive(ref)).rejects.toThrow('Original mount retired');
      });
    } finally { stop(); }
  });

  test('relayed approval uses the actual native scope and expires with Main', async () => {
    const calls: string[] = [];
    const main = { ...parent('Main', 0, 'main', 'approval-parent'), hasUI: true, ui: {
      async approve(request: { full: string }) { calls.push(request.full); return 'deny'; },
    } } as ExtensionContext;
    const stopApproval = registerSharedApproval(main)!;
    const stop = registerNativeParent(main, task => ({ route: coordinator(main, task) }));
    const opts = options(main, 'Approval', 'approval', 0);
    try {
      stage(main, opts);
      await routeSubprocess(async actual => {
        const route = coordinator(main, { member: actual.id, name: actual.id, role: 'task', assignment: opts.task,
          callId: 'approval', itemIndex: 0 });
        const ctx = child(route);
        consumeRoute(ctx);
        const stopChild = registerSharedApproval(ctx, route, routeSessionAuthority().approval)!;
        try {
          const runner = withSharedApproval({ cwd: ctx.cwd, sessionId: ctx.sessionManager.getSessionId(), hasUI: () => false,
            getUIContext: () => ({}) } as ExtensionRunner, ctx.agent);
          expect(await runner.getUIContext().approve!({ full: 'Write requested', compact: 'Write' })).toBe('deny');
          expect(calls).toEqual([expect.stringContaining('mount/Approval')]);
          stopApproval();
          await expect(runner.getUIContext().approve!({ full: 'Second write', compact: 'Write' })).rejects.toThrow('approval session ended');
          expect(calls).toHaveLength(1);
        } finally { stopChild(); }
        return { id: actual.id } as SingleResult;
      }, opts);
    } finally { stop(); stopApproval(); }
  });

  test('the real native task tool feeds each admitted child its mounted cwd and expert capabilities', () => {
    const dir = mkdtempSync(join(tmpdir(), 'conductor-native-route-'));
    try {
      const agent = join(dir, 'agent');
      mkdirSync(agent);
      const preload = fileURLToPath(new URL('../bin/shared-hooks.ts', import.meta.url));
      const fixture = fileURLToPath(new URL('./fixtures/native-task-routes.ts', import.meta.url));
      const lsp = Bun.which('gopls') && Bun.which('go') ? 'gopls' : '';
      const result = Bun.spawnSync([process.execPath, '--no-env-file', '--no-install', '--preload', preload, fixture], {
        timeout: lsp ? 15000 : 11000,
        env: { ...process.env, TEST_ROOT: dir, PI_CODING_AGENT_DIR: agent, OMP_PROFILE: '', PI_PROFILE: '', PI_OFFLINE: '1', OMP_AUTH_ENCRYPT: '0',
          TEST_NATIVE_LSP: lsp, GOPROXY: 'off', GOSUMDB: 'off', GOTOOLCHAIN: 'local', GOWORK: 'off' },
      });
      expect(result.exitCode, result.stderr.toString() || result.stdout.toString()).toBe(0);
      expect(result.stdout.toString()).toContain('Native task routed four coordinators and four experts');
      expect(result.stdout.toString()).toContain('Native coordinator released its retained eval while Main kept its own.');
      if (lsp) expect(result.stdout.toString()).toContain('Native gopls applied the branch rename to both Go files without changing Main.');
      else console.warn('Native LSP rename probe skipped: Go and gopls are required.');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 16000);

  test('native Main survives extension reload and retires only the failed or cancelled coordinator requests', () => {
    const dir = mkdtempSync(join(tmpdir(), 'conductor-native-reload-'));
    try {
      const agent = join(dir, 'agent');
      mkdirSync(agent);
      const preload = fileURLToPath(new URL('../bin/shared-hooks.ts', import.meta.url));
      const fixture = fileURLToPath(new URL('./fixtures/native-reload.ts', import.meta.url));
      const result = Bun.spawnSync([process.execPath, '--no-env-file', '--no-install', '--preload', preload, fixture], {
        timeout: 20000,
        env: { ...process.env, OMP_CONDUCTOR_ROOT: dir, PI_CODING_AGENT_DIR: agent, OMP_PROFILE: '', PI_PROFILE: '',
          PI_OFFLINE: '1', OMP_AUTH_ENCRYPT: '0' },
      });
      expect(result.exitCode, result.stderr.toString() || result.stdout.toString()).toBe(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 21000);

  test('a real Worker retains native proc cancellation without targeting another owner or stale generation', () => {
    const preload = fileURLToPath(new URL('../bin/shared-hooks.ts', import.meta.url));
    const fixture = fileURLToPath(new URL('./native-proc-worker.ts', import.meta.url));
    const result = Bun.spawnSync([process.execPath, '--no-env-file', '--no-install', '--preload', preload, fixture], { timeout: 8000 });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(result.stdout.toString()).toContain('cancelled its native job');
  }, 9000);
}
