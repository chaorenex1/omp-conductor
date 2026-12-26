import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { AsyncJobManager } from '@oh-my-pi/pi-coding-agent/async/job-manager';
import { type } from '@oh-my-pi/omptype';
import type { ExecutorOptions } from '@oh-my-pi/pi-coding-agent/task/executor';
import type { SingleResult } from '@oh-my-pi/pi-coding-agent/task/task-details';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { ledgerTransaction, putCall } from '../src/workspace/checkpoints.ts';
import { bindNativeShellParent, guardTool, shellJobKey } from '../src/host/boundary.ts';
import type * as BoundaryModule from '../src/host/boundary.ts';
import type { Ticket } from '../src/planning/model.ts';
import { bindAttempt, createPlanGroup, createPlanTicket, reservePlan, startAttempt } from '../src/planning/plan.ts';
import { launchCoordinator, refusedDispatchMembers, WorkspaceOwner } from '../src/host/dispatch.ts';
import { applyExpertReport } from '../src/tools/expert.ts';
import { NativeJobAudit } from '../src/host/jobs.ts';
import { nativeIntent } from '../src/host/policy.ts';
import { assertHealthyView, connectProvider, serveProvider } from '../src/workspace/provider.ts';
import { consumeRoute, delegateRoutes, grantSpawn, routeSubprocess, type CoordinatorRoute } from '../src/host/route.ts';
import type { Workspace } from '../src/workspace/workspace.ts';
import { openWorkspaceStore, type WorkspaceIntent, type WorkspaceStore } from '../src/storage/workspace-store.ts';

if (!Bun.isMainThread) {
  self.onmessage = async ({ data }: MessageEvent<string>) => {
    const client = connectProvider(data, 'backend');
    try { self.postMessage(await client.status()); }
    catch (error) { self.postMessage({ error: String(error) }); }
    finally { await client.close(); }
  };
} else {
  test('a native task grant binds exactly one actual child to its parent and call', async () => {
    const route: CoordinatorRoute = { kind: 'coordinator', member: 'Coordinator-Test', parent: 'Main',
      parentSid: 'owned-parent', parentCwd: 'verified-parent', role: 'task', cwd: 'assigned-root', goalId: 'goal', expectedEpoch: 0, resume: false, jobMode: 'block' };
    const parent = (sid: string) => ({ agent: { id: 'Main' }, cwd: route.parentCwd,
      sessionManager: { getSessionId: () => sid } } as ExtensionContext);
    const child = { agent: { id: route.member, kind: 'sub', name: 'task', depth: 1, parentId: 'Main' }, cwd: route.cwd } as ExtensionContext;
    const event = { invocationKind: 'task', spawnKey: route.member, parentToolCallId: 'native-call', agent: 'task' };
    const opts = { id: route.member, parentAgentId: 'Main', agent: { name: 'task', source: 'bundled' },
      parentToolCallId: 'native-call', taskDepth: 0, cwd: route.parentCwd } as ExecutorOptions;
    const revoke = delegateRoutes([route]);
    try {
      expect(grantSpawn(parent('replacement-parent'), event)?.block).toBe(true);
      expect(grantSpawn(parent('owned-parent'), event)).toBeUndefined();
      expect(grantSpawn(parent('owned-parent'), event)?.block).toBe(true);
      const final = async (options: ExecutorOptions) => {
        expect(options.cwd).toBe('assigned-root');
        expect(() => consumeRoute({ ...child, cwd: 'wrong-root' })).toThrow('Unverified');
        expect(consumeRoute(child)).toBe(route);
        expect(() => consumeRoute(child)).toThrow('Unverified');
        return { id: options.id } as SingleResult;
      };
      await expect(routeSubprocess(final, { ...opts, parentToolCallId: 'renamed-call' })).rejects.toThrow('Unrouted');
      await expect(routeSubprocess(final, opts)).resolves.toMatchObject({ id: route.member });
      await expect(routeSubprocess(final, opts)).rejects.toThrow('Unrouted');
    } finally { revoke(); }
  });

  test('the native runner stops before prompting if a routed session has no trusted admission', () => {
    const preload = fileURLToPath(new URL('../bin/shared-hooks.ts', import.meta.url));
    const routes = new URL('../src/host/route.ts', import.meta.url).href;
    execFileSync(process.execPath, ['--no-env-file', '--no-install', '--preload', preload, '--eval', `
      import assert from 'node:assert/strict';
      import { AsyncResource } from 'node:async_hooks';
      import { ExtensionRunner } from '@oh-my-pi/pi-coding-agent/extensibility/extensions/runner';
      import { completeRouteStartup, consumeRoute, delegateRoutes, failRouteStartup, grantSpawn, routeSubprocess } from ${JSON.stringify(routes)};
      const parent = { agent: { id: 'Main' }, cwd: 'root', sessionManager: { getSessionId: () => 'parent' } };
      const detached = new AsyncResource('outside-route');
      for (const disposition of ['missing', 'rejected', 'admitted']) {
        const member = 'Coordinator-' + disposition;
        const route = { kind: 'coordinator', member, parent: 'Main', parentSid: 'parent', parentCwd: 'root', role: 'task',
          cwd: 'root', goalId: 'goal', expectedEpoch: 1, resume: false, jobMode: 'block' };
        const revoke = delegateRoutes([route]);
        try {
          grantSpawn(parent, { invocationKind: 'task', spawnKey: member, agent: 'task', parentToolCallId: disposition });
          await routeSubprocess(async () => {
            const agent = { kind: 'sub', id: member, name: 'task', depth: 1, parentId: 'Main' };
            const sessionManager = { getSessionId: () => member, getCwd: () => 'root' };
            const context = { agent, cwd: 'root', sessionManager };
            const runner = detached.runInAsyncScope(() =>
              new ExtensionRunner([], {}, 'root', sessionManager, {}, undefined, undefined, undefined, undefined, agent));
            if (disposition !== 'missing') {
              consumeRoute(context);
              if (disposition === 'admitted') completeRouteStartup(context);
              else failRouteStartup(context, new Error('The assigned mount generation changed.'));
            }
            const start = runner.emit({ type: 'session_start' });
            if (disposition === 'admitted') await start;
            else {
              await assert.rejects(start, disposition === 'rejected' ? /mount generation changed/ : /trusted workspace extension did not finish/);
              if (disposition === 'missing') assert.throws(() => consumeRoute(context), /Unverified/);
              assert.throws(() => completeRouteStartup(context), /stopped waiting/);
            }
            return { id: member };
          }, { id: member, parentAgentId: 'Main', agent: { name: 'task', source: 'bundled' },
            parentToolCallId: disposition, taskDepth: 0, cwd: 'root' });
        } finally { revoke(); }
      }
    `], { stdio: 'pipe' });
  });

  test('a queued coordinator launch rechecks recovery authority before constructing a child', async () => {
    const route: CoordinatorRoute = { kind: 'coordinator', member: 'Coordinator-Queued', parent: 'Main',
      parentSid: 'main-session', parentCwd: 'root', role: 'task', cwd: 'root', goalId: 'goal', expectedEpoch: 3, resume: true, jobMode: 'block' };
    const parent = { agent: { id: route.parent }, cwd: route.parentCwd, sessionManager: { getSessionId: () => route.parentSid } } as ExtensionContext;
    let drained = true;
    const revoke = delegateRoutes([route], undefined, () => { if (!drained) throw new Error('The previous run acquired an unresolved provider.'); });
    try {
      expect(grantSpawn(parent, { invocationKind: 'task', spawnKey: route.member, parentToolCallId: 'native-call', agent: route.role })).toBeUndefined();
      drained = false;
      const options = { id: route.member, parentAgentId: route.parent, agent: { name: route.role, source: 'bundled' },
        parentToolCallId: 'native-call', taskDepth: 0, cwd: route.parentCwd } as ExecutorOptions;
      await expect(routeSubprocess(async () => { throw new Error('Unexpected native child construction'); }, options))
        .rejects.toThrow('previous run acquired an unresolved provider');
    } finally { revoke(); }
  });

  test('actual native requests cannot escape a verified workspace or disguise a move', async () => {
    const root = mkdtempSync(join(tmpdir(), 'conductor-native-scope-'));
    try {
      mkdirSync(join(root, 'src'));
      writeFileSync(join(root, 'src', 'x.txt'), 'initial\n');
      const ticket = { id: 'T1', resources: ['src'] } as Ticket;
      if (process.platform !== 'win32') {
        await expect(nativeIntent('write', { path: 'SRC/x.txt' }, root, ticket)).rejects.toThrow('outside duty T1');
      }
      await expect(nativeIntent('edit', { path: 'src/x.txt', old_string: 'initial', new_string: 'next' }, root, ticket, 'replace'))
        .resolves.toEqual({ kind: 'write', paths: ['src/x.txt'] });
      await expect(nativeIntent('edit', { input: '*** Begin Patch\n*** Update File: src/x.txt\n*** Move to: private.txt\n@@\n-initial\n+next\n*** End Patch' }, root, ticket, 'apply_patch'))
        .rejects.toThrow('outside duty T1');
      await expect(nativeIntent('read', { path: '../x.txt' }, root, ticket)).rejects.toThrow('outside the assigned');
      await expect(nativeIntent('read', { path: 'src/x.txt;../outside.txt' }, root, ticket)).rejects.toThrow('outside the assigned');
      await expect(nativeIntent('grep', { pattern: 'x', path: '["src","../outside"]' }, root, ticket)).rejects.toThrow('outside the assigned');
      await expect(nativeIntent('write', { path: 'agent://Coordinator-Test' }, root, ticket))
        .resolves.toEqual({ kind: 'message', member: 'Coordinator-Test' });
      await expect(nativeIntent('write', { path: '[x.txt#C0DE]' }, root, { ...ticket, resources: ['[x.txt#C0DE]'] }))
        .rejects.toThrow('literal path');
      await expect(nativeIntent('bash', { command: 'node worker.cjs', name: 'writer-service' }, root, ticket))
        .rejects.toThrow('Named shell services');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('native wrapping keeps callable schemas and shares admission across module instances', async () => {
    const parameters = type({ path: 'string' });
    class NativeTool {
      name = 'read';
      label = 'Read';
      description = 'Read fixture';
      parameters = parameters;
      #label = 'native receiver';
      async execute() { return { content: [] }; }
      display() { return this.#label; }
    }
    const actor = { id: 'Main', kind: 'main', name: 'main', depth: 0 } as const;
    const runner = { sessionId: 'fixture', cwd: 'root' };
    const wrapped = guardTool(new NativeTool(), runner, { ...actor });
    expect(wrapped.parameters).toBe(parameters);
    expect(wrapped.parameters.assert({ path: 'fixture.txt' })).toEqual({ path: 'fixture.txt' });
    expect(wrapped.display()).toBe('native receiver');
    // A query forces a separate module instance, like OMP's extension loader.
    const separate = await import(new URL('../src/host/boundary.ts?fixture-instance', import.meta.url).href) as typeof BoundaryModule;
    const release = separate.installToolGate(runner.sessionId, actor, (_name, _cwd, run, args) => run(...args));
    try {
      await expect(wrapped.execute()).resolves.toEqual({ content: [] });
      const impostor = guardTool(new NativeTool(), runner, { ...actor, id: 'Other' });
      expect(() => impostor.execute()).toThrow('alternate tool actor');
    } finally { release(); }
  });

  test('resume does not submit a native task when the previous provider launch is unresolved', () => {
    const root = mkdtempSync(join(tmpdir(), 'conductor-recovery-denied-'));
    let store: WorkspaceStore | undefined;
    try {
      const storage = new URL('../src/storage/workspace-store.ts', import.meta.url).href;
      execFileSync(process.execPath, ['--no-env-file', '--no-install', '--eval', `
        import { openWorkspaceStore } from ${JSON.stringify(storage)};
        const previous = openWorkspaceStore(process.cwd(), 'isolated');
        previous.start('A prior goal with unknown provider launch.');
        const lease = previous.claimCoordinator('old-session');
        previous.mutate(board => { board.workspace.provider = { state: 'starting', instance: 'unresolved-start' }; }, lease);
        previous.close();
      `], { cwd: root, stdio: 'pipe' });
      store = openWorkspaceStore(root, 'isolated');
      const before = store.view();
      const main = {
        agent: { kind: 'main', id: 'Main' },
        invokeTool: () => { throw new Error('Unexpected coordinator spawn'); },
      } as unknown as ExtensionContext;
      expect(() => launchCoordinator(main, store!, root, { resume: true }, undefined)).toThrow(/reconcile.*previous coordinator/i);
      expect(store.view()).toEqual(before);
    } finally {
      store?.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('dispatch refuses a real branch switch before mounting or changing group checkpoints', async () => {
    const root = mkdtempSync(join(tmpdir(), 'conductor-target-switch-'));
    let store: WorkspaceStore | undefined;
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
    try {
      git('init', '-qb', 'main');
      writeFileSync(join(root, 'x.txt'), 'original\\n');
      git('add', 'x.txt');
      git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'initial');
      store = openWorkspaceStore(root, 'isolated');
      store.start('Preserve the verified project root.');
      const lease = store.claimCoordinator('coord');
      store.setBaseline(prepareBaseline(root), lease);
      const id = store.mutate(board => {
        createPlanGroup(board, 'backend');
        return createPlanTicket(board, { group: 'backend', title: 'Update x', brief: 'Change x only.',
          taskSummary: 'Write', reviewSummary: 'Review', roleSource: 'temporary', role: 'task', roleLabel: 'Writer', reviewer: '',
          access: 'produce', criteria: ['x is updated'], resources: ['x.txt'], depends: [] }).id;
      }, lease);
      const before = store.view();
      git('switch', '-qc', 'other');
      const owner = new WorkspaceOwner(store, root, lease, 'Coordinator', 'Main');
      const ctx = { invokeTool: () => { throw new Error('Unexpected native dispatch'); } } as unknown as ExtensionContext;
      await expect(owner.dispatch(ctx, [id], undefined, undefined)).rejects.toThrow('Git target branch changed');
      expect(owner.provider).toBeUndefined();
      expect(store.view().workspace?.provider).toBeUndefined();
      expect(store.view().groups).toEqual(before.groups);
      expect(store.view().tickets).toEqual(before.tickets);
    } finally {
      store?.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('independent reports commit from the same revision, but an own unfinished operation blocks report publication', () => {
    const root = mkdtempSync(join(tmpdir(), 'conductor-report-'));
    let store: WorkspaceStore | undefined;
    try {
      execFileSync('git', ['init', '-qb', 'main'], { cwd: root });
      execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', '-c', 'commit.gpgsign=false',
        'commit', '--allow-empty', '-qm', 'initial'], { cwd: root });
      store = openWorkspaceStore(root, 'isolated');
      store.start('Concurrent reports.');
      const lease = store.claimCoordinator('coord');
      store.setBaseline(prepareBaseline(root), lease);
      const [backend, frontend, busy] = store.mutate((board, db) => {
        createPlanGroup(board, 'backend');
        createPlanGroup(board, 'frontend');
        const tickets = ['backend', 'frontend', 'backend'].map((group, i) => createPlanTicket(board, {
          group, title: `Duty ${i}`, brief: 'Report progress.', taskSummary: `Duty${i}`, reviewSummary: 'Review',
          roleSource: 'temporary', role: 'task', roleLabel: 'Writer', reviewer: '', access: 'produce',
          criteria: ['Progress is reported'], resources: [`work${i}.txt`], depends: [],
        }).id);
        return reservePlan(board, db, tickets, lease.session).map((row, i) =>
          bindAttempt(board, startAttempt(board, row, join(root, row.group), `${row.group}-view`), `expert-${i}`));
      }, lease);
      const expectedRevision = store.view().workspace!.goalRev;
      const report = { outcome: 'blocked', summary: 'Dependencies are unavailable.', evidence: ['Observed unavailable input.'] } as const;
      const payload = { ...report, evidence: [...report.evidence] };
      const intentFor = (attempt: typeof backend): WorkspaceIntent => ({
        goalId: lease.goalId, runEpoch: lease.runEpoch, kind: 'handoff', expectedRevision, opKey: 'report',
        attemptId: attempt.attemptId, actorSid: attempt.sid!, authRev: attempt.authRev,
        mountGeneration: attempt.generation, rootIdentity: attempt.rootIdentity,
      });
      store.mutate((board, db) => putCall(ledgerTransaction(board, db, busy.group), {
        callId: 'writing', attempt: busy, paths: ['work2.txt'], resources: ['work2.txt'], generated: [],
        start: { id: 'baseline', seq: 0 }, phase: 'running',
      }), lease);
      const first = applyExpertReport(store, intentFor(backend), backend, payload);
      const second = applyExpertReport(store, intentFor(frontend), frontend, payload);
      expect([first.state, second.state]).toEqual(['succeeded', 'succeeded']);
      expect(second.publishedRevision).toBe(first.publishedRevision! + 1);
      const denied = intentFor(busy);
      expect(() => applyExpertReport(store!, denied, busy, payload)).toThrow('WRITERS_PENDING');
      expect(store.receipt(denied, denied.attemptId, denied.opKey)).toBeNull();
      const after = store.view();
      expect(after.tickets.map(ticket => ticket.status)).toEqual(['blocked', 'blocked', 'running']);
      expect(after.tickets[2]!.active?.attemptId).toBe(busy.attemptId);
      expect(applyExpertReport(store, intentFor(backend), backend, payload)).toEqual(first);
      expect(store.view()).toEqual(after);
    } finally {
      store?.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('native job facts survive recent-row eviction and keep exact transfer ownership', async () => {
    const manager = new AsyncJobManager({});
    const expert = new NativeJobAudit(manager, 'Expert');
    const parent = new NativeJobAudit(manager, 'Coordinator');
    try {
      const completed = Array.from({ length: 6 }, (_, i) =>
        manager.publishCompleted('bash', `writer ${i}`, { text: 'done' }, { ownerId: 'Expert' }));
      const finish = Promise.withResolvers<string>();
      const live = manager.register('bash', 'transferred writer', () => finish.promise, { ownerId: 'Expert', toolCallId: 'opaque' });
      const pending = manager.getJob(live)!;
      const before = expert.bashEvidence('opaque', { ids: [...completed, live], owner: 'Expert', foregroundSuccess: true });
      expect(before.terminal?.length).toBe(6);
      expect(manager.transferJobs('Expert', 'Coordinator').map(job => job.id)).toEqual([live]);
      manager.evictCompletedJobs({ ownerId: 'Expert' });
      finish.resolve('done');
      await pending.promise;
      const after = parent.bashEvidence('opaque', before, { transferred: new Set([live]) });
      expect(after.terminal?.filter(fact => fact.owner === 'Expert')).toHaveLength(6);
      expect(after.terminal?.find(fact => fact.id === live)).toMatchObject({ owner: 'Coordinator', status: 'completed' });
      expect(after.generations?.[live]).toBe(pending.generation);
    } finally {
      expert.close();
      parent.close();
      await manager.dispose();
    }
  });

  test('transferred descendants follow the native parent generation, not duplicate expert call IDs', async () => {
    const manager = new AsyncJobManager({});
    const left = new NativeJobAudit(manager, 'BackendExpert');
    const right = new NativeJobAudit(manager, 'FrontendExpert');
    const coordinator = new NativeJobAudit(manager, 'Coordinator');
    const pending = Promise.withResolvers<string>();
    const callId = 'same-session-local-id';
    try {
      const root = (ownerId: string) => {
        const id = manager.register('bash', `root for ${ownerId}`, () => pending.promise, { ownerId, toolCallId: callId, origin: 'command' });
        const { generation } = manager.getJob(id)!;
        return { id, generation };
      };
      const a = root('BackendExpert');
      const b = root('FrontendExpert');
      const remembered = left.bashEvidence(callId, { ids: [a.id], foregroundSuccess: true });
      const other = right.bashEvidence(callId, { ids: [b.id], foregroundSuccess: true });
      expect(manager.transferJobs('BackendExpert', 'Coordinator').map(job => job.id)).toEqual([a.id]);
      expect(manager.transferJobs('FrontendExpert', 'Coordinator').map(job => job.id)).toEqual([b.id]);
      const fork = (parentJob: typeof a) => {
        const id = manager.register('bash', `child of ${parentJob.id}`, () => pending.promise,
          bindNativeShellParent(manager, 'bash', { origin: 'shellChild', parentJob }));
        return { id, generation: manager.getJob(id)!.generation };
      };
      const aa = fork(a);
      const aaa = fork(aa);
      const bb = fork(b);
      const stale = manager.register('bash', 'stale parent generation', () => pending.promise, {
        ownerId: 'Coordinator', origin: 'shellChild', toolCallId: shellJobKey(a.id, b.generation),
      });
      const backend = coordinator.bashEvidence(callId, remembered, { transferred: new Set([a.id]) });
      const frontend = coordinator.bashEvidence(callId, other, { transferred: new Set([b.id]) });
      expect(backend.ids).toEqual([a.id, aa.id, aaa.id]);
      expect(frontend.ids).toEqual([b.id, bb.id]);
      expect(backend.generations?.[aaa.id]).toBe(aaa.generation);
      expect(backend.ids).not.toContain(stale);
    } finally {
      pending.resolve('done');
      left.close();
      right.close();
      coordinator.close();
      await manager.dispose();
    }
  });

  test('a partially refused native batch does not revoke admitted or unknown members', () => {
    const result = { results: [], async: { state: 'running', jobId: 'accepted', type: 'task' },
      progress: [{ id: 'rejected', status: 'failed' }, { id: 'accepted', status: 'running' }] } satisfies Parameters<typeof refusedDispatchMembers>[0];
    expect(refusedDispatchMembers(result, ['accepted', 'rejected', 'unknown'])).toEqual(['rejected']);
  });

  test('a real Bun Worker reaches only its granted owner relay', async () => {
    const view = { cwd: 'root/view', rootIdentity: 'identity/view', generation: 1, seq: 1, writableHandles: 0 };
    const status = { instance: 'test-instance', epoch: 1, pid: process.pid, backend: 'winfsp',
      mountRoot: 'root', rootIdentity: 'root/identity', views: { backend: view,
        frontend: { ...view, ioFault: { seq: 1, operation: 'read', status: 1, fileId: '42', offset: '0', length: 16 } } } } as const;
    const refuse = () => { throw new Error('Unexpected provider operation.'); };
    const provider: Workspace = { status: async () => status,
      openView: refuse, checkpoint: refuse, capture: refuse, inspect: refuse, snapshot: refuse, close: refuse };
    let active = true;
    const relay = serveProvider(provider, 'backend', () => { if (!active) throw new Error('Attempt revoked.'); });
    const worker = new Worker(import.meta.url);
    const request = () => {
      const { resolve, reject, promise } = Promise.withResolvers<unknown>();
      worker.onmessage = event => resolve(event.data);
      worker.onerror = reject;
      worker.postMessage(relay.capability);
      return promise;
    };
    try {
      const returned = await request();
      expect(returned).toEqual({ ...status, views: { backend: view } });
      expect(() => assertHealthyView(status, 'frontend')).toThrow('WORKSPACE_IO_FAULT');
      expect(() => assertHealthyView(status, 'backend')).not.toThrow();
      active = false;
      expect(await request()).toEqual({ error: 'Error: Attempt revoked.' });
    } finally {
      worker.terminate();
      relay.close();
    }
  });
}
