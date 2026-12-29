import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { AsyncJobManager } from '@oh-my-pi/pi-coding-agent/async/job-manager';
import { Settings } from '@oh-my-pi/pi-coding-agent/config/settings';
import { type } from '@oh-my-pi/omptype';
import { AgentRegistry, type AgentRef } from '@oh-my-pi/pi-coding-agent/registry/agent-registry';
import type { AgentReviver } from '@oh-my-pi/pi-coding-agent/registry/agent-lifecycle';
import type { AgentSessionHandle } from '@oh-my-pi/pi-coding-agent/session/agent-session-handle';
import { getBundledAgent } from '@oh-my-pi/pi-coding-agent/task/agents';
import type { ExecutorOptions } from '@oh-my-pi/pi-coding-agent/task/executor';
import { cfgTaskDisabledAgents, cfgTaskMaxRecursionDepth } from '@oh-my-pi/pi-coding-agent/task/settings';
import { resolveEffectiveSubagentPolicy, type StructuredSubagentRequest } from '@oh-my-pi/pi-coding-agent/task/structured-subagent';
import { prompt as nativePrompt } from '@oh-my-pi/pi-utils';
import type { SingleResult } from '@oh-my-pi/pi-coding-agent/task/task-details';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { ledgerTransaction, putCall, writeState } from '../src/workspace/checkpoints.ts';
import { appendNativeModelContext, bindNativeJob, bindNativeJobRun, guardTool, installToolGate, nativeShellCall, openNativeEvalCell,
  shellJobKey, withNativeEvalCell } from '../src/host/boundary.ts';
import type * as BoundaryModule from '../src/host/boundary.ts';
import { bindAttempt, createPlanGroup, executions, startAttempt } from '../src/planning/plan.ts';
import { WorkspaceOwner } from '../src/host/dispatch.ts';
import { beginExecution } from './execution-fixture.ts';
import { applyExpertReport } from '../src/tools/expert.ts';
import { NativeJobAudit, operationJobResult } from '../src/host/jobs.ts';
import { nativeIntent } from '../src/host/policy.ts';
import { assertHealthyView, connectProvider, serveProvider } from '../src/workspace/provider.ts';
import { authorizeNativeTask, bindDelegatedPeer, bindNativeRolePolicy, bindRouteReviver, captureNativeInput, completeRouteStartup, consumeRoute,
  findDelegatedPeer, identifyNativeTask, nativeTaskJobCall, pinNativeRoles, registerNativeDelegate, registerNativeParent, routeSessionAuthority,
  routedPrompt, routeSubprocess, routeWorker, validateNativePoolWorker, type CoordinatorRoute, type ExpertRoute, type NativeTask } from '../src/host/route.ts';
import { delegatedNativeRef } from '../src/host/peer.ts';
import type { Workspace } from '../src/workspace/workspace.ts';
import { controlLocation, latestControlGoal } from '../src/storage/control-db.ts';
import { openWorkspaceStore, type WorkspaceIntent, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { nativeColdRevival, nativeGoalRollover } from './p3-package-cases.ts';
import { call, type Driver, Evidence, Fixture, type Json, rpc } from './p0-driver.ts';
import { native, object, run, scripted, string } from './p1-live-driver.ts';

const templateUrl = new URL('../prompts/system/subagent-system-prompt.md', import.meta.resolve('@oh-my-pi/pi-coding-agent/task/executor'));

function promptOutput(member: string, cwd: string, structured: boolean) {
  const role = getBundledAgent('task')!.systemPrompt;
  const original = readFileSync(templateUrl, 'utf8');
  const quote = 'Quoted exactly: No TODO tracking, no progress updates. `yield` {{role}} $& 中文';
  const values = { agent: role, context: quote, cwd, structured, pendingJobs: structured ? 'handoff' : 'block',
    ircSelfId: member, ircPeers: [{ id: 'Peer', displayName: 'Peer', kind: 'sub', status: 'running' }] };
  const routed = routedPrompt(member, cwd, original);
  const rendered = nativePrompt.render(routed?.template ?? original, values);
  return { rendered, instructions: routed?.instructions, native: nativePrompt.render(original, values), quote };
}

function expectedTeamPrompt(native: string) {
  return native
    .replace(/^No TODO tracking, no progress updates\./m,
      'Do not use native personal TODO tracking or routine progress updates. Use the project planning and reporting tools as specified below.')
    .replace('- Messages: only a question that blocks you or a blocker/decision report, sent directly to the one agent that can answer. Short; never long-form content.\n- NEVER send FYI, progress, or "editing <file>" announcements.',
      '- For team work, discuss changes, questions, blockers, and useful results directly with the affected members. Use their exact current project addresses.')
    .replace('Message Main only for questions, blockers, or decisions — never progress or completion reports.',
      'Report project outcomes as described in the Conductor instructions.');
}

function nativeOptions(route: CoordinatorRoute | ExpertRoute) {
  return { id: route.member, cwd: route.parentCwd, parentAgentId: route.parent, parentToolCallId: route.callId,
    index: route.itemIndex, agent: getBundledAgent(route.role)!, taskDepth: route.kind === 'coordinator' ? 0 : 1,
    task: 'Read only your native item.', context: '  Native shared context quoted as-is  ', solutionSpace: 'Use the mounted inputs.',
  } as ExecutorOptions;
}

function nativeParent(route: CoordinatorRoute | ExpertRoute) {
  return { agent: { id: route.parent, depth: route.kind === 'coordinator' ? 0 : 1 }, cwd: route.parentCwd,
    sessionManager: { getSessionId: () => route.parentSid } } as ExtensionContext;
}

function pin(opts: ExecutorOptions, sid: string, items: { agent?: string }[] = [{}]) {
  pinNativeRoles(sid, opts.parentToolCallId!, { tasks: items }, items.map(() => ({ agent: opts.agent, effectiveAgent: opts.agent })));
}

if (!Bun.isMainThread) {
  self.onmessage = async ({ data }: MessageEvent<string | ExecutorOptions>) => {
    if (typeof data !== 'string') {
      try {
        await routeWorker(async () => {
          self.postMessage({ ...promptOutput(data.id, data.cwd, true), worker: !Bun.isMainThread });
          return { id: data.id } as SingleResult;
        }, { options: data, chainRoot: undefined });
      } catch (error) { self.postMessage({ error: String(error) }); }
      return;
    }
    const client = connectProvider(data, 'backend');
    try { self.postMessage(await client.status()); }
    catch (error) { self.postMessage({ error: String(error) }); }
    finally { await client.close(); }
  };
} else {
  test('approved native items preserve individual prompts, results and parent authority', async () => {
    const route: CoordinatorRoute = { kind: 'coordinator', member: 'NativeAdmission', parent: 'Main',
      parentSid: 'owned-parent', parentCwd: 'verified-parent', role: 'task', cwd: 'assigned-root', goalId: 'goal',
      expectedEpoch: 0, claimEpoch: 1, callId: 'native-call', itemIndex: 0, jobMode: 'block' };
    const child = { agent: { id: route.member, kind: 'sub', name: 'task', depth: 1, parentId: 'Main' }, cwd: route.cwd } as ExtensionContext;
    const options = nativeOptions(route);
    const attempts: NativeTask[] = [];
    const release = registerNativeParent(nativeParent(route), task => {
      attempts.push(task);
      return { route: { ...route, member: task.member, itemIndex: task.itemIndex } };
    });
    try {
      expect(() => identifyNativeTask(options, route.parentSid, 'task', false)).toThrow('authenticated native task');
      authorizeNativeTask(route.parentSid, route.callId);
      expect(() => identifyNativeTask(options, route.parentSid, 'eval', false)).toThrow('authenticated native task');
      expect(() => identifyNativeTask(options, route.parentSid, 'task', true)).toThrow('isolation');
      pin(options, route.parentSid, [{}, {}]);
      identifyNativeTask(options, route.parentSid, 'task', false, 'RequestedName', options.agent);
      const expected = { id: options.id, output: 'native result' } as SingleResult;
      const final = async (actual: ExecutorOptions) => {
        expect(actual).toMatchObject({ cwd: route.cwd, task: options.task, context: options.context, solutionSpace: options.solutionSpace });
        expect(() => consumeRoute({ ...child, cwd: 'wrong-root' })).toThrow('Unverified');
        const { rendered, instructions, native, quote } = promptOutput(route.member, actual.cwd, false);
        expect(rendered).toContain(quote);
        expect(rendered).toContain('You cannot finish with an unnamed background job running.');
        expect(rendered).toBe(expectedTeamPrompt(native));
        expect(instructions).toContain('# Conductor · Coordinator');
        const unrelated = promptOutput('UnrelatedSubtask', actual.cwd, false);
        expect(unrelated.instructions).toBeUndefined();
        expect(unrelated.rendered).toBe(unrelated.native);
        expect(consumeRoute(child)).toMatchObject(route);
        expect(() => consumeRoute(child)).toThrow('Unverified');
        return expected;
      };
      await expect(routeSubprocess(final, { ...options, parentToolCallId: 'renamed-call' })).rejects.toThrow('authenticated parent and call');
      await expect(routeSubprocess(final, options)).resolves.toBe(expected);
      await expect(routeSubprocess(final, options)).rejects.toThrow('authenticated parent and call');
      const peer = { ...options, id: 'NextChild', index: 1, task: 'Use only this second body.' };
      identifyNativeTask(peer, route.parentSid, 'task', false, 'RequestedName', peer.agent);
      const fail = new Error('Native child failed before producing a result');
      await expect(routeSubprocess(async actual => {
        expect(actual.task).toBe(peer.task);
        throw fail;
      }, peer)).rejects.toBe(fail);
      expect(attempts.map(({ member, name, itemIndex, roleSource }) => [member, name, itemIndex, roleSource?.kind]))
        .toEqual([[route.member, 'RequestedName', 0, 'task'], ['NextChild', 'RequestedName', 1, 'task']]);
      await expect(routeSubprocess(final, peer)).rejects.toThrow('authenticated parent and call');
    } finally { release(); }
    expect(() => identifyNativeTask(options, route.parentSid, 'task', false)).toThrow('authenticated native task');
  });

  test('a non-team native task and Worker retain the original inputs and runner', async () => {
    const options = { id: 'Unrelated', cwd: 'native root', parentToolCallId: 'original',
      agent: { name: 'other', source: 'user' }, index: 0 } as ExecutorOptions;
    identifyNativeTask(options, 'unrelated-session', 'eval', true);
    const expected = { id: options.id } as SingleResult;
    await expect(routeSubprocess(async original => {
      expect(original).toBe(options);
      return expected;
    }, options)).resolves.toBe(expected);
    const request = { options, chainRoot: undefined };
    await expect(routeWorker(async original => {
      expect(original).toBe(request);
      return expected;
    }, request)).resolves.toBe(expected);
  });

  test('a parked expert reopens only the original authorized native attempt and session', async () => {
    const route: ExpertRoute = { kind: 'expert', member: 'Lead.Parked', parent: 'Lead',
      parentSid: 'owner-sid', parentCwd: 'root', role: 'task', cwd: 'mount', provider: 'capability', jobMode: 'block',
      callId: 'begin', itemIndex: 0,
      attempt: { id: 'T1', member: 'Lead.Parked', group: 'inspection', attemptId: 'duty', authRev: 3, runEpoch: 2,
        parentSid: 'owner-sid', state: 'starting', role: 'task', session: 'Lead', phase: 'work', version: 1 } };
    const parent = nativeParent(route);
    const expert = (sid: string) => ({ agent: { id: route.member, kind: 'sub', parentId: route.parent, name: 'task', depth: 2 },
      cwd: route.cwd, sessionManager: { getSessionId: () => sid } } as ExtensionContext);
    const parked = { id: route.member, generation: 5, parentId: route.parent, kind: 'sub', status: 'parked',
      sessionFile: 'original.jsonl', session: null } as AgentRef;
    const session = { instanceKey: 'rebuilt-same-sid' } as AgentSessionHandle;
    let revoked = false;
    let reopenedSid = 'expert-sid';
    let opened = 0;
    const revoke = registerNativeParent(parent, task => ({ route: { ...route, callId: task.callId } }));
    try {
      authorizeNativeTask(route.parentSid, route.callId);
      const opts = nativeOptions(route);
      pin(opts, route.parentSid);
      identifyNativeTask(opts, route.parentSid, 'task', false, undefined, opts.agent);
      const { promise, resolve } = Promise.withResolvers<AgentReviver>();
      await routeSubprocess(async options => {
        expect(options.keepAlive).toBe(true);
        const nativeRevive: AgentReviver = async () => {
          opened++;
          expect(routeSessionAuthority().resumeSid).toBe('expert-sid');
          expect(consumeRoute(expert(reopenedSid))).toMatchObject(route);
          return session;
        };
        expect(bindRouteReviver(nativeRevive, { ...parked, sessionFile: null })).toBeNull();
        const revive = bindRouteReviver(nativeRevive, parked);
        if (!revive) throw new Error('The original peer must have a warm reviver.');
        expect(consumeRoute(expert('expert-sid'))).toMatchObject(route);
        completeRouteStartup(expert('expert-sid'), async () => {
          if (revoked) throw new Error('The attempt is no longer authorized.');
        });
        resolve(revive);
        return { id: route.member } as SingleResult;
      }, opts);
      const revive = await promise;
      expect(() => consumeRoute(expert('expert-sid'))).toThrow('Unverified');
      await expect(revive({ ...parked, generation: 6 })).rejects.toThrow(/not the original/);
      await expect(revive({ ...parked, sessionFile: 'replaced.jsonl' })).rejects.toThrow(/not the original/);
      await expect(revive({ ...parked, status: 'aborted' })).rejects.toThrow(/not the original/);
      expect(opened).toBe(0);
      reopenedSid = 'replacement-sid';
      await expect(revive(parked)).rejects.toThrow('Unverified');
      reopenedSid = 'expert-sid';
      await expect(revive(parked)).resolves.toBe(session);
      revoked = true;
      await expect(revive(parked)).rejects.toThrow('no longer authorized');
      expect(opened).toBe(2);
      authorizeNativeTask(route.parentSid, 'disabled');
      const disabled = { ...nativeOptions(route), parentToolCallId: 'disabled', enableIrc: false };
      pin(disabled, route.parentSid);
      identifyNativeTask(disabled, route.parentSid, 'task', false, undefined, disabled.agent);
      await routeSubprocess(async options => {
        expect(options.keepAlive).toBe(false);
        expect(bindRouteReviver(async () => session, parked)).toBeNull();
        return { id: route.member } as SingleResult;
      }, disabled);
    } finally { revoke(); }
  });

  test('a routed expert on a real Worker retains the native structured return, peer and job protocols', async () => {
    const route: ExpertRoute = { kind: 'expert', member: 'Lead.Probe', parent: 'Lead',
      parentSid: 'lease', parentCwd: 'root', role: 'task', cwd: 'mount', provider: 'fixture', jobMode: 'handoff',
      callId: 'worker-spawn', itemIndex: 0,
      attempt: { id: 'T1', member: 'Lead.Probe', group: 'probe', attemptId: 'a1', authRev: 1, runEpoch: 1,
        parentSid: 'lease', state: 'starting', role: 'task', session: 'Lead', phase: 'work', version: 1 } };
    const worker = new Worker(import.meta.url);
    const release = registerNativeParent(nativeParent(route), () => ({ route }));
    try {
      authorizeNativeTask(route.parentSid, route.callId);
      const options = nativeOptions(route);
      pin(options, route.parentSid, [{ agent: 'task' }]);
      identifyNativeTask(options, route.parentSid, 'task', false, undefined, options.agent);
      const routed = Promise.withResolvers<ExecutorOptions>();
      await routeSubprocess(async actual => {
        routed.resolve({ ...actual, onCleanupDeferred: undefined });
        return { id: route.member } as SingleResult;
      }, options);
      const transferred = await routed.promise;
      const drift = Promise.withResolvers<string>();
      worker.onmessage = event => drift.resolve(event.data.error);
      worker.onerror = drift.reject;
      worker.postMessage({ ...transferred, agent: { ...transferred.agent, tools: ['read'] } });
      expect(await drift.promise).toContain('routed OMP Agent definition changed');
      const { promise, resolve, reject } = Promise.withResolvers<ReturnType<typeof promptOutput> & { worker: boolean }>();
      worker.onmessage = event => event.data.error ? reject(new Error(event.data.error)) : resolve(event.data);
      worker.onerror = reject;
      worker.postMessage(transferred);
      const result = await promise;
      expect(result.worker).toBe(true);
      expect(result.rendered).toContain(result.quote);
      expect(result.rendered).toContain('Execute; report results with `yield`.');
      expect(result.rendered).toContain('Yield protocol:');
      expect(result.rendered).toContain('Running bash jobs, including `nohup` and `disown`, pass to your parent with your result.');
      expect(result.rendered).toContain('`Peer`');
      expect(result.rendered).toBe(expectedTeamPrompt(result.native));
      expect(result.instructions).toContain('handoff');
      expect(result.instructions).not.toContain('# Conductor · Coordinator');
    } finally { release(); worker.terminate(); }
  });

  test('the native preload leaves unrelated sdk.ts modules loadable', () => {
    const root = mkdtempSync(join(tmpdir(), 'conductor-sdk-filter-'));
    try {
      const unrelated = join(root, 'sdk.ts');
      writeFileSync(unrelated, 'export default "unrelated-sdk";');
      const preload = fileURLToPath(new URL('../bin/shared-hooks.ts', import.meta.url));
      execFileSync(process.execPath, ['--no-env-file', '--no-install', '--preload', preload, '--eval', `
        import assert from 'node:assert/strict';
        import marker from ${JSON.stringify(pathToFileURL(unrelated).href)};
        assert.equal(marker, 'unrelated-sdk');
      `], { stdio: 'pipe' });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('a real Worker proc write cancels only the matching root job and owner generations', () => {
    const preload = fileURLToPath(new URL('../bin/shared-hooks.ts', import.meta.url));
    const script = fileURLToPath(new URL('./native-proc-worker.ts', import.meta.url));
    const result = execFileSync(process.execPath, ['--no-env-file', '--no-install', '--preload', preload, script],
      { encoding: 'utf8', timeout: 9_000, stdio: 'pipe' });
    expect(result).toMatch(/Worker [1-9]\d* cancelled root job \S+ generation \d+ under owner generation \d+/);
  }, 10_000);

  test('the installed task schema distinguishes explicit and omitted roles on managed calls', () => {
    const preload = fileURLToPath(new URL('../bin/shared-hooks.ts', import.meta.url));
    execFileSync(process.execPath, ['--no-env-file', '--no-install', '--preload', preload, '--eval', `
      import assert from 'node:assert/strict';
      import { getTaskSchema } from '@oh-my-pi/pi-coding-agent/task/types';
      const opts = { isolationEnabled: false, batchEnabled: true };
      const request = { context: 'shared', tasks: [
        { name: 'Temporary', task: 'Use default tools', solutionSpace: 'Mounted inputs only' },
        { name: 'Named', agent: 'task', task: 'Use named tools', solutionSpace: 'Mounted inputs only' },
      ] };
      const managed = getTaskSchema({ ...opts, conductorPreserveOmission: true }).assert(request);
      assert.equal(Object.hasOwn(managed.tasks[0], 'agent'), false);
      assert.equal(managed.tasks[1].agent, 'task');
      const standalone = getTaskSchema(opts).assert(request);
      assert.equal(standalone.tasks[0].agent, 'task');
    `], { stdio: 'pipe' });
  });

  test('the native runner stops before prompting if a routed session has no trusted admission', () => {
    const preload = fileURLToPath(new URL('../bin/shared-hooks.ts', import.meta.url));
    const routes = new URL('../src/host/route.ts', import.meta.url).href;
    execFileSync(process.execPath, ['--no-env-file', '--no-install', '--preload', preload, '--eval', `
      import assert from 'node:assert/strict';
      import { AsyncResource } from 'node:async_hooks';
      import { readFileSync } from 'node:fs';
      import { ExtensionRunner } from '@oh-my-pi/pi-coding-agent/extensibility/extensions/runner';
      import { authorizeNativeTask, completeRouteStartup, consumeRoute, failRouteStartup, identifyNativeTask,
        pinNativeRoles, registerNativeParent, routedPrompt, routeSubprocess } from ${JSON.stringify(routes)};
      const template = readFileSync(new URL(${JSON.stringify(templateUrl.href)}), 'utf8');
      const parent = { agent: { id: 'Main', depth: 0 }, cwd: 'root', sessionManager: { getSessionId: () => 'parent' } };
      const detached = new AsyncResource('outside-route');
      for (const disposition of ['missing', 'rejected', 'no-prompt', 'admitted']) {
        const member = { missing: 'AbsentAdmission', rejected: 'RejectedAdmission', 'no-prompt': 'MissingPrompt', admitted: 'TrustedAdmission' }[disposition];
        const route = { kind: 'coordinator', member, parent: 'Main', parentSid: 'parent', parentCwd: 'root', role: 'task',
          cwd: 'root', goalId: 'goal', expectedEpoch: 1, callId: disposition, itemIndex: 0, jobMode: 'block' };
        const revoke = registerNativeParent({
          ...parent, sessionManager: { getSessionId: () => disposition }
        }, () => ({ route: { ...route, parentSid: disposition } }));
        try {
          authorizeNativeTask(disposition, disposition);
          const options = { id: member, parentAgentId: 'Main', agent: { name: 'task', source: 'bundled' },
            parentToolCallId: disposition, index: 0, taskDepth: 0, cwd: 'root' };
          pinNativeRoles(disposition, disposition, {}, [{ agent: options.agent, effectiveAgent: options.agent }]);
          identifyNativeTask(options, disposition, 'task', false, undefined, options.agent);
          await routeSubprocess(async () => {
            const agent = { kind: 'sub', id: member, name: 'task', depth: 1, parentId: 'Main' };
            const sessionManager = { getSessionId: () => member, getCwd: () => 'root' };
            const context = { agent, cwd: 'root', sessionManager };
            const runner = detached.runInAsyncScope(() =>
              new ExtensionRunner([], {}, 'root', sessionManager, {}, undefined, undefined, undefined, undefined, agent));
            if (disposition !== 'no-prompt') routedPrompt(member, 'root', template);
            if (disposition !== 'missing') {
              consumeRoute(context);
              if (disposition === 'rejected') failRouteStartup(context, new Error('The assigned mount generation changed.'));
              else completeRouteStartup(context);
            }
            const start = runner.emit({ type: 'session_start' });
            if (disposition === 'admitted') await start;
            else {
              await assert.rejects(start, disposition === 'rejected' ? /mount generation changed/
                : disposition === 'no-prompt' ? /known OMP team system prompt was not built/ : /trusted workspace extension did not finish/);
              if (disposition === 'missing') assert.throws(() => consumeRoute(context), /Unverified/);
              assert.throws(() => completeRouteStartup(context), /stopped waiting/);
            }
            return { id: member };
          }, options);
        } finally { revoke(); }
      }
    `], { stdio: 'pipe' });
  });

  test('a queued coordinator launch rechecks recovery authority before constructing a child', async () => {
    const route: CoordinatorRoute = { kind: 'coordinator', member: 'ReviewRecovery', parent: 'Main',
      parentSid: 'main-session', parentCwd: 'root', role: 'task', cwd: 'root', goalId: 'goal', expectedEpoch: 3, claimEpoch: 4,
      callId: 'native-call', itemIndex: 0, jobMode: 'block' };
    let input: string | undefined;
    const release = registerNativeParent(nativeParent(route), () => ({ route,
      revalidate() { throw new Error('The previous run acquired an unresolved provider.'); } }), text => { input = text; });
    try {
      const raw = '  Original user subject\nQuoted: no Git commit.\n';
      captureNativeInput('unrelated-session', 'Do not record this');
      expect(input).toBeUndefined();
      captureNativeInput(route.parentSid, raw);
      expect(input).toBe(raw);
      captureNativeInput(route.parentSid, '/ordinary-command must not become a goal');
      expect(input).toBe(raw);
      authorizeNativeTask(route.parentSid, route.callId);
      const options = nativeOptions(route);
      pin(options, route.parentSid);
      identifyNativeTask(options, route.parentSid, 'task', false, undefined, options.agent);
      await expect(routeSubprocess(async () => { throw new Error('Unexpected native child construction'); }, options))
        .rejects.toThrow('previous run acquired an unresolved provider');
    } finally { release(); }
  });

  test('named OMP roles never turn into a bundled fallback or change between preflight and dispatch', async () => {
    const route: ExpertRoute = { kind: 'expert', member: 'Lead.Member', parent: 'Lead',
      parentSid: 'native-role-fixture', parentCwd: 'real', role: 'reviewer', cwd: 'view', provider: 'fixture', jobMode: 'block',
      callId: 'selected', itemIndex: 0,
      attempt: { id: 'record', member: 'Lead.Member', group: 'group', attemptId: 'attempt', authRev: 1, runEpoch: 1,
        parentSid: 'native-role-fixture', state: 'starting', role: 'reviewer', session: 'Lead', phase: 'work', version: 1 } };
    const release = registerNativeParent(nativeParent(route), (task) => {
      expect(task.name).toBe('Member');
      return { route: { ...route, attempt: { ...route.attempt, roleSource: task.roleSource } } };
    });
    try {
      authorizeNativeTask(route.parentSid, route.callId);
      const selected = nativeOptions(route);
      const agent = { ...selected.agent, source: 'user' as const, tools: ['read'], systemPrompt: 'Original review' };
      const authorized = { ...selected, agent };
      pin(authorized, route.parentSid, [{ agent: 'reviewer' }]);
      const drift = { ...authorized, agent: { ...agent, systemPrompt: 'Changed review' } };
      expect(() => identifyNativeTask(drift, route.parentSid, 'task', false, 'Member', drift.agent)).toThrow('definition changed');
      identifyNativeTask(authorized, route.parentSid, 'task', false, 'Member', agent);
      const result = await routeSubprocess(async actual => {
        expect(actual.keepAlive).toBe(false);
        const child = { agent: { id: route.member, kind: 'sub', name: 'reviewer', depth: 2, parentId: route.parent },
          cwd: route.cwd } as ExtensionContext;
        const entered = consumeRoute(child);
        expect(entered.kind === 'expert' && entered.attempt.roleSource).toMatchObject({ kind: 'agent', source: 'user', name: 'reviewer' });
        return { output: actual.agent.systemPrompt } as SingleResult;
      }, authorized);
      expect(result.output).toBe('Original review');

      const defaultCall = { ...authorized, parentToolCallId: 'missing-default' };
      authorizeNativeTask(route.parentSid, 'missing-default');
      expect(() => pin(defaultCall, route.parentSid)).toThrow('bundled temporary task');
    } finally { release(); }
  });

  test('live OMP policy can refuse a prepared launch and an otherwise valid warm wake', async () => {
    const role = 'ConductorLivePolicyFixture';
    const route: ExpertRoute = { kind: 'expert', member: 'Lead.Policy', parent: 'Lead', parentSid: 'live-policy-parent',
      parentCwd: '.', cwd: 'policy-mount', role, provider: 'fixture', jobMode: 'block',
      callId: 'launch', itemIndex: 0,
      attempt: { id: 'probe', member: 'Lead.Policy', group: 'review', attemptId: 'policy', authRev: 1, runEpoch: 1,
        parentSid: 'live-policy-parent', state: 'starting', role, session: 'Lead', phase: 'work', version: 1 } };
    const definition = { ...getBundledAgent('task')!, name: role, source: 'user' as const };
    const settings = Settings.isolated({ 'task.maxRecursionDepth': 3 });
    const nativeSession = { cwd: '.', settings, taskDepth: 1, hasUI: false, getSessionFile: () => null,
      getSessionSpawns: () => '*', getSessionAgents: () => [definition] };
    const nativeRequest: StructuredSubagentRequest = { invocationKind: 'task', assignment: 'Review', agent: role,
      session: nativeSession as StructuredSubagentRequest['session'] };
    const prepared = await resolveEffectiveSubagentPolicy(nativeRequest);
    const release = registerNativeParent(nativeParent(route), task => ({ route: { ...route, callId: task.callId } }));
    const child = { agent: { id: route.member, kind: 'sub', name: role, depth: 2, parentId: route.parent },
      cwd: route.cwd, sessionManager: { getSessionId: () => 'parked-policy' } } as ExtensionContext;
    const ref = { id: route.member, generation: 41, kind: 'sub', parentId: route.parent, status: 'parked',
      sessionFile: 'parked-policy.jsonl', session: null } as AgentRef;
    try {
      const selected = async (callId: string) => {
        authorizeNativeTask(route.parentSid, callId);
        const opts = { ...nativeOptions(route), agent: definition, parentToolCallId: callId, settings };
        pin(opts, route.parentSid, [{ agent: role }]);
        identifyNativeTask(opts, route.parentSid, 'task', false, undefined, definition);
        await bindNativeRolePolicy(opts, nativeRequest, prepared, resolveEffectiveSubagentPolicy);
        return opts;
      };
      const disabled = await selected('disabled-before-launch');
      cfgTaskDisabledAgents.override(settings, [role]);
      await expect(routeSubprocess(async () => { throw new Error('Unexpected child construction'); }, disabled))
        .rejects.toThrow(`${role}" is disabled`);
      cfgTaskDisabledAgents.override(settings, []);

      const opts = await selected(route.callId);
      const ready = Promise.withResolvers<AgentReviver>();
      const revived = { instanceKey: 'revived-policy' } as AgentSessionHandle;
      await routeSubprocess(async actual => {
        consumeRoute(child);
        completeRouteStartup(child, async () => {});
        const warm = bindRouteReviver(async () => { consumeRoute(child); return revived; }, ref, actual);
        if (!warm) throw new Error('The unchanged fixture must have a native warm reviver.');
        ready.resolve(warm);
        return { id: route.member } as SingleResult;
      }, opts);
      const wake = await ready.promise;
      cfgTaskDisabledAgents.override(settings, [role]);
      await expect(wake(ref)).rejects.toThrow(`${role}" is disabled`);
      cfgTaskDisabledAgents.override(settings, []);
      cfgTaskMaxRecursionDepth.override(settings, 1);
      await expect(wake(ref)).rejects.toThrow('maximum depth is 1');
      cfgTaskMaxRecursionDepth.override(settings, 3);
      await expect(wake(ref)).resolves.toBe(revived);
    } finally { release(); }
  });

  test('a nested native child uses its expert mount and keeps the outer job pending through deferred cleanup', async () => {
    const root = 'mount-root';
    const expert: ExpertRoute = { kind: 'expert', member: 'Lead.Expert', parent: 'Lead',
      parentSid: 'lead-sid', parentCwd: 'worktree', role: 'task', cwd: root, provider: 'fixture', jobMode: 'handoff',
      callId: 'expert-spawn', itemIndex: 0,
      attempt: { id: 'job', member: 'Lead.Expert', group: 'g', attemptId: 'attempt', authRev: 1, runEpoch: 1,
        parentSid: 'lead-sid', state: 'active', role: 'task', session: 'Lead', phase: 'work', version: 1, sid: 'nested-parent' } };
    const parent = { agent: { id: expert.member, kind: 'sub', parentId: expert.parent, name: 'task', depth: 2 },
      cwd: root, sessionManager: { getSessionId: () => 'nested-parent' } } as ExtensionContext;
    const child = { ...parent, cwd: root,
      agent: { ...parent.agent, id: 'Lead.Expert.Writer', parentId: expert.member, depth: 3 } } as ExtensionContext;
    const options = { ...nativeOptions(expert), cwd: root, id: child.agent.id, parentAgentId: expert.member,
      parentToolCallId: 'inner-native-task', taskDepth: 2 };
    const release = registerNativeDelegate(parent, expert, 'nested-parent');
    const started = Promise.withResolvers<void>();
    const cleanup = Promise.withResolvers<void>();
    try {
      authorizeNativeTask('nested-parent', 'inner-native-task', 'mounted-command');
      expect(nativeTaskJobCall('nested-parent', 'inner-native-task')).toEqual({ toolCallId: 'mounted-command' });
      pin(options, 'nested-parent');
      identifyNativeTask(options, 'nested-parent', 'task', false, undefined, options.agent);
      let ended = false;
      const launched = routeSubprocess(async actual => {
        expect(actual.cwd).toBe(root);
        expect(actual.keepAlive).toBe(false);
        const routed = consumeRoute(child);
        expect(routed.kind === 'delegated' && routed.delegation.outerCallId).toBe('mounted-command');
        expect(promptOutput(child.agent.id, root, false).instructions).toBeUndefined();
        actual.onCleanupDeferred!(cleanup.promise);
        started.resolve();
        return { output: 'nested result' } as SingleResult;
      }, options).then(result => { ended = true; return result; });
      await Promise.race([started.promise, launched]);
      const checkpoint = Promise.withResolvers<void>();
      setImmediate(checkpoint.resolve);
      await checkpoint.promise;
      expect(ended).toBe(false);
      cleanup.resolve();
      expect((await launched).output).toBe('nested result');
    } finally { cleanup.resolve(); release(); }
  });

  test.each([false, true])('native eval child with pooling=%s keeps its outer operation and exact identity', async pooled => {
    const cwd = 'eval-mount';
    const sid = `eval-expert-sid-${pooled}`;
    const expert: ExpertRoute = { kind: 'expert', member: 'Lead.EvalExpert', parent: 'Lead',
      parentSid: 'eval-lead', parentCwd: 'real', role: 'task', cwd, provider: 'fixture', jobMode: 'block',
      callId: 'launch-expert', itemIndex: 0,
      attempt: { id: 'eval', member: 'Lead.EvalExpert', group: 'probe', attemptId: 'eval-attempt', authRev: 1, runEpoch: 1,
        parentSid: 'eval-lead', state: 'active', role: 'task', session: 'Lead', phase: 'work', version: 1, sid } };
    const parent = { agent: { id: expert.member, depth: 2, kind: 'sub', name: 'task', parentId: 'Lead' }, cwd,
      sessionManager: { getSessionId: () => sid } } as ExtensionContext;
    const member = `${expert.member}.Child${Number(pooled)}`;
    const sessionManager = { getSessionId: () => 'auth-eval-child', getCwd: () => cwd };
    const child = { agent: { id: member, depth: 3, kind: 'sub', name: 'task', parentId: expert.member },
      cwd, sessionManager } as ExtensionContext;
    const registry = AgentRegistry.global();
    const manager = new AsyncJobManager({});
    const audit = new NativeJobAudit(manager, expert.member);
    const release = registerNativeDelegate(parent, expert, sid);
    const gate = installToolGate(sid, parent.agent, (_name, _cwd, run, args) => run(...args));
    const start = Promise.withResolvers<void>();
    const opts = { ...nativeOptions(expert), id: member, cwd, parentAgentId: expert.member, parentToolCallId: undefined, taskDepth: 2,
      conductorPoolWorker: pooled };
    const evalTool = guardTool({ name: 'eval', label: 'Eval', description: 'Start an eval child', parameters: type({}),
      async execute(callId: string) {
        const close = openNativeEvalCell(sid, callId);
        try {
          return withNativeEvalCell(sid, callId, () => {
            const owner = { ownerId: expert.member };
            const run = bindNativeJobRun('task', owner, async () => {
              await start.promise;
              identifyNativeTask(opts, sid, 'eval', false, undefined, opts.agent);
              const result = await routeSubprocess(async actual => {
                expect(actual.keepAlive).toBe(pooled);
                const entered = consumeRoute(child);
                expect(entered.kind).toBe('delegated');
                const register = () => registry.register({ id: member, displayName: 'Child', kind: 'sub', parentId: expert.member,
                  session: { sessionManager } as unknown as AgentSessionHandle });
                const original = register();
                const remove = await bindDelegatedPeer({ sid: sessionManager.getSessionId(), cwd, parent: expert.member,
                  member, generation: original.generation, expertSid: sid, outerCallId: callId });
                let replacement: AgentRef | undefined;
                try {
                  const peer = await findDelegatedPeer(sid, member);
                  expect(delegatedNativeRef(peer, sid, cwd)).toBe(original);
                  expect(delegatedNativeRef(peer, sid, cwd, 'another-call')).toBeUndefined();
                  if (pooled) await expect(validateNativePoolWorker(sid, expert.member, member)).resolves.toBe(original.generation);
                  registry.unregister(member, original);
                  replacement = register();
                  expect(delegatedNativeRef(peer, sid, cwd)).toBeUndefined();
                } finally {
                  registry.unregister(member, replacement ?? original);
                  await remove();
                }
                return { output: 'delegated result' } as SingleResult;
              }, opts);
              return result.output;
            });
            const id = manager.register('task', 'eval agent', run, bindNativeJob(manager, 'task', owner));
            return { content: [], details: { id } };
          });
        } finally { close?.(); }
      } }, { sessionId: sid, cwd }, parent.agent);
    try {
      expect(() => identifyNativeTask(opts, sid, 'eval', false, undefined, opts.agent)).toThrow('authenticated native task or expert eval');
      const after = audit.mark();
      const result = await evalTool.execute('eval-root');
      expect(audit.operationEvidence('eval-root', { ids: [] }, { after }).ids).toEqual([result.details.id]);
      expect(() => withNativeEvalCell(sid, 'eval-root', () => {})).toThrow('lost its authorized workspace operation');
      start.resolve();
      await manager.getJob(result.details.id)!.promise;
      expect(audit.operationEvidence('eval-root', { ids: [] }, { after }).terminal)
        .toMatchObject([{ id: result.details.id, status: 'completed' }]);
    } finally {
      start.resolve();
      await manager.dispose();
      audit.close();
      gate();
      release();
    }
  });

  test('actual native requests cannot escape a verified workspace or disguise a move', async () => {
    const root = mkdtempSync(join(tmpdir(), 'conductor-native-scope-'));
    try {
      mkdirSync(join(root, 'src'));
      writeFileSync(join(root, 'src', 'x.txt'), 'initial\n');
      await expect(nativeIntent('edit', { path: 'src/x.txt', old_string: 'initial', new_string: 'next' }, root, 'replace'))
        .resolves.toEqual({ kind: 'write', paths: ['src/x.txt'] });
      const move = (to: string) => nativeIntent('edit', {
        input: `*** Begin Patch\n*** Update File: src/x.txt\n*** Move to: ${to}\n@@\n-initial\n+next\n*** End Patch`,
      }, root, 'apply_patch');
      await expect(move('private.txt')).resolves.toEqual({ kind: 'write', paths: expect.arrayContaining(['src/x.txt', 'private.txt']) });
      await expect(move('../outside.txt')).rejects.toThrow('outside the assigned');
      await expect(nativeIntent('read', { path: 'skill://verification-before-completion' }, root, undefined, true))
        .resolves.toEqual({ kind: 'write', paths: null });
      await expect(nativeIntent('read', { path: '../x.txt' }, root)).rejects.toThrow('outside the assigned');
      await expect(nativeIntent('read', { path: 'src/x.txt;../outside.txt' }, root)).rejects.toThrow('outside the assigned');
      await expect(nativeIntent('grep', { pattern: 'x', path: '["src","../outside"]' }, root)).rejects.toThrow('outside the assigned');
      await expect(nativeIntent('write', { path: 'agent://NativeAdmission' }, root))
        .resolves.toEqual({ kind: 'message', member: 'NativeAdmission' });
      await expect(nativeIntent('write', { path: '[x.txt#C0DE]' }, root)).rejects.toThrow('literal path');
      await expect(nativeIntent('bash', { command: 'node worker.cjs', name: 'writer-service' }, root))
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

  for (const mode of ['local', 'isolated'] as const) {
    test.skipIf(process.env.OMP_CONDUCTOR_LIVE !== '1')(
      `routed transcripts cannot be cold-revived (${mode})`, async () => {
        const root = mkdtempSync(join(tmpdir(), 'conductor-transcript-'));
        try { await nativeColdRevival(root, mode); }
        finally { rmSync(root, { recursive: true, force: true }); }
      }, 25000,
    );
  }

  test.skipIf(process.env.OMP_CONDUCTOR_LIVE !== '1')('after native release of a completed run, Main starts a fresh goal from exact user text', async () => {
    const root = mkdtempSync(join(tmpdir(), 'conductor-goal-rollover-'));
    try { await nativeGoalRollover(root, 'local'); }
    finally { rmSync(root, { recursive: true, force: true }); }
  }, 30000);

  test.skipIf(process.env.OMP_CONDUCTOR_LIVE !== '1')('unbound Main can query recovery repeatedly without claiming or upgrading an existing goal', async () => {
    const root = mkdtempSync(join(tmpdir(), 'conductor-unbound-recovery-'));
    const fixture = new Fixture(new Evidence(root, 'unbound-recovery', 'isolated'), { isolated: true, dirty: false });
    try {
      const config = join(fixture.profile, 'config.yml');
      writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, 'utf8')), dev: { autoqa: false } }));
      const store = openWorkspaceStore(fixture.cwd, 'local');
      try { store.start('Continue an existing goal without claiming it'); }
      finally { store.close(); }
      using db = new Database(controlLocation(fixture.cwd).file, { strict: true });
      db.exec('UPDATE goals SET format=6');
      const current = latestControlGoal(db);
      const before = current.get();
      const { workspace, hostMainSid } = JSON.parse(before!.snapshot).board;
      expect(hostMainSid).toBeUndefined();
      expect(workspace).toMatchObject({ mode: 'local' });
      expect(workspace.coordinator).toBeUndefined();
      const query = call('board_query', { action: 'recovery' });
      const driver = scripted(fixture, {
        async *Main() {
          const beforeBinding = yield* run(call('board', {}));
          expect(beforeBinding).toMatchObject({ state: 'main_unbound', stage: 'awaiting_authorized_resume',
            runEpoch: workspace.runEpoch, recoveryQuery: { action: 'recovery' },
            nextStep: expect.stringContaining('If the existing goal is safe to resume') });
          expect(JSON.stringify(beforeBinding)).not.toContain('Continue an existing goal without claiming it');
          const historical = yield* run(call('board_query', { action: 'report', executionId: 'any', attemptId: 'any' }));
          expect(historical).toEqual(beforeBinding);
          const diagnostics = yield* run(call('board_query', { action: 'diagnostics' }));
          expect(diagnostics).toMatchObject({ state: 'main_unbound', evidence: { path: '.omp/conductor/state.db' },
            reportIssue: { available: false, sent: false, message: expect.stringContaining('No report was sent') } });
          for (let i = 0; i < 2; i++) {
            const report = yield* run(query);
            expect(report).toMatchObject({ state: 'ready_to_resume', owner: { state: 'none' },
              goalId: workspace.goalId, runEpoch: workspace.runEpoch, format: 6,
              nextStep: expect.stringMatching(/continue the previous goal/i) });
            expect(current.get()).toEqual(before);
          }
        },
      });
      try { await rpc(driver, 'P0-fixture-command: Read recovery without launching an agent.'); }
      finally { driver.stop(); }
      expect(current.get()).toEqual(before);
    } finally {
      fixture.clean();
      rmSync(root, { recursive: true, force: true });
    }
  }, 12_000);

  test.skipIf(process.env.OMP_CONDUCTOR_LIVE !== '1')('oversized Main recovery details retain their version across samples and never expose a fence token', async () => {
    const root = mkdtempSync(join(tmpdir(), 'conductor-recovery-pages-'));
    const fixture = new Fixture(new Evidence(root, 'recovery-pages', 'local'), { isolated: false, dirty: false });
    const groupIds = Array.from({ length: 85 }, (_, index) =>
      `RecoveryGroup${String.fromCharCode(65 + Math.floor(index / 26), 65 + index % 26)}`);
    const fence = crypto.randomUUID();
    try {
      const store = openWorkspaceStore(fixture.cwd, 'local');
      try {
        store.start('Inspect the retained recovery scope');
        const lease = store.claimCoordinator('owner-with-recovery-scope');
        store.setBaseline(prepareBaseline(fixture.cwd), lease);
        store.mutate((board, db) => {
          for (const id of groupIds) createPlanGroup(board, id);
          const tx = ledgerTransaction(board, db, groupIds[0]!);
          tx.state.fence = { token: fence, kind: 'restore', epoch: lease.runEpoch, generation: 2 };
          writeState(tx);
        }, lease);
      } finally { store.close(); }
      using db = new Database(controlLocation(fixture.cwd).file, { readonly: true, strict: true });
      const persisted = latestControlGoal(db);
      const before = persisted.get();
      const query = call('board_query', { action: 'recovery' });
      const driver = scripted(fixture, {
        async *Main() {
          const board = yield* run(call('board', {}));
          expect(board).toMatchObject({ state: 'main_unbound', nextStep: expect.stringContaining('Continue in the original Main') });
          expect(board).not.toHaveProperty('groups');
          expect(board).not.toHaveProperty('goal');
          const compact = yield* run(query);
          expect(compact).toMatchObject({
            state: 'owner_active', owner: { state: 'active', retained: true }, nextStep: expect.any(String),
            branches: expect.arrayContaining([expect.objectContaining({ groupId: groupIds[0], phase: 'protected' })]),
          });
          expect(JSON.stringify(compact)).not.toContain(fence);
          let next: Json | null = object(object(compact.continuation).next);
          expect(next).toMatchObject({ action: 'recovery', detailPath: [], detailOffset: 0 });
          const version = string(next.detailVersion);
          // The RPC child samples its own real clock; follow the old continuation in a later tick.
          await Bun.sleep(20);
          const later = yield* run(query);
          expect(Number(later.sampledAt)).toBeGreaterThan(Number(compact.sampledAt));
          expect(object(object(later.continuation).next).detailVersion).toBe(version);
          const chunks: string[] = [];
          while (next) {
            const page: Json = yield* run(call('board_query', next));
            expect(page.version).toBe(version);
            expect(JSON.stringify(page)).not.toContain(fence);
            chunks.push(string(page.chunk));
            next = page.next === null ? null : object(page.next);
          }
          const reassembled = chunks.join('');
          expect(reassembled).not.toContain(fence);
          const recovered = JSON.parse(reassembled);
          expect(recovered.branches.map((entry: Json) => entry.groupId)).toEqual(groupIds);
          expect(recovered.branches[0]).toMatchObject({ phase: 'protected', gap: true,
            protection: [expect.stringContaining('restore reservation')] });
          expect(persisted.get()).toEqual(before);
        },
      });
      try { await rpc(driver, 'P0-fixture-command: Inspect the retained recovery scope across pages.'); }
      finally { driver.stop(); }
    } finally {
      fixture.clean();
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);

  test.skipIf(process.env.OMP_CONDUCTOR_LIVE !== '1')('native skill and prelaunch directions preserve exact input across coordinator admission and resume', async () => {
    const root = mkdtempSync(join(tmpdir(), 'conductor-input-sources-'));
    const fixture = new Fixture(new Evidence(root, 'input-sources', 'local'), { isolated: false, dirty: false });
    const original = '/skill:startup-fixture P0-fixture-command: Start the original goal.  ';
    const earlierDirections = ['  Do not commit Git.  ', ' Keep the fixture files unchanged. '];
    const resumedDirection = '  P0-fixture-command: On reopening, verify the existing result.  ';
    const start = call('task', { name: 'InputLead', agent: 'task', task: 'Manage the current goal.', solutionSpace: 'Do not change Git.' });
    const readBoard = () => {
      const store = openWorkspaceStore(fixture.cwd, 'local');
      try { return store.view(); } finally { store.close(); }
    };
    try {
      const skill = join(fixture.profile, 'skills', 'startup-fixture');
      mkdirSync(skill, { recursive: true });
      writeFileSync(join(skill, 'SKILL.md'), '---\nname: startup-fixture\ndescription: Exercise native skill workspace startup.\n---\n\nUse the native task tool for the fixture.\n');
      let acknowledged = 0;
      const initial: Driver = scripted(fixture, {
        async *Main() {
          await initial.until('both user directions admitted before launch', () => acknowledged === earlierDirections.length || undefined);
          yield* native(start);
          yield* native(call('wait', {}));
        },
        async *Coordinator() {
          expect(readBoard().goal).toBe(original);
          expect(readBoard().control?.feedback.map(({ feedbackId, text }) => [feedbackId, text]))
            .toEqual(earlierDirections.map((text, i) => [i + 1, text]));
          yield* run(call('project', { action: 'create', text: original, source: 'startup' }));
          for (const [i, text] of earlierDirections.entries()) {
            yield* run(call('project', { action: 'update', revision: i + 1, text, source: `feedback:${i + 1}` }));
          }
        },
      });
      try { await rpc(initial, original, { inputs: earlierDirections, onInputAccepted() { acknowledged++; } }); }
      finally { initial.stop(); }
      const prior = readBoard();
      expect(prior.workspace?.coordinator).toBeUndefined();
      expect(prior.closed).toBe(false);

      const resumed = scripted(fixture, {
        async *Main() {
          yield* native(start);
          yield* native(call('wait', {}));
        },
        async *Coordinator() {
          const board = readBoard();
          expect(board.workspace?.goalId).toBe(prior.workspace?.goalId);
          expect(board.goal).toBe(original);
          expect(board.control?.feedback.map(({ feedbackId, text }) => [feedbackId, text]))
            .toEqual([...earlierDirections, resumedDirection].map((text, i) => [i + 1, text]));
          yield* run(call('project', { action: 'update', revision: 3, text: resumedDirection, source: 'feedback:3' }));
        },
      });
      try { await rpc(resumed, resumedDirection); } finally { resumed.stop(); }
      expect(readBoard().goalPlan).toMatchObject({ revision: 4, text: resumedDirection });
    } finally {
      fixture.clean();
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);

  test('native admission refuses a real branch switch before mounting or changing group checkpoints', async () => {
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
      store.mutate(board => {
        board.workspace!.coordinatorMember = 'DeliveryLead';
        createPlanGroup(board, 'backend', { memberNames: ['EditSource'] });
      }, lease);
      const before = store.view();
      git('switch', '-qc', 'other');
      const owner = new WorkspaceOwner(store, root, lease, 'DeliveryLead', 'Main');
      const rejected = await owner.prepareExpert({ member: 'DeliveryLead.EditSource', name: 'EditSource', role: 'task',
        callId: 'dispatch', itemIndex: 0 }).catch(error => error);
      expect(rejected).toBeInstanceOf(Error);
      expect((rejected as Error).message).toContain('Git target branch changed');
      expect(owner.provider).toBeUndefined();
      expect(store.view().workspace?.provider).toBeUndefined();
      expect(store.view().groups).toEqual(before.groups);
      expect(executions(store.view())).toEqual([]);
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
      const [backend, frontend, busy] = store.mutate(board => {
        board.workspace!.coordinatorMember = 'DeliveryLead';
        createPlanGroup(board, 'backend', { memberNames: ['ReportBackend', 'WriteBackend'] });
        createPlanGroup(board, 'frontend', { memberNames: ['ReportFrontend'] });
        return ['ReportBackend', 'ReportFrontend', 'WriteBackend'].map((name, i) => {
          const row = beginExecution(board, { name, parentSid: lease.session });
          return bindAttempt(board, startAttempt(board, row, join(root, row.group), `${row.group}-view`), `expert-${i}`);
        });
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
        callId: 'writing', attempt: busy, paths: ['work2.txt'],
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
      expect(executions(after).map(execution => execution.status)).toEqual(['blocked', 'blocked', 'running']);
      expect(executions(after)[2]!.active?.attemptId).toBe(busy.attemptId);
      expect(applyExpertReport(store, intentFor(backend), backend, payload)).toEqual(first);
      expect(store.view()).toEqual(after);
    } finally {
      store?.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('the next native model call sees the current revision without replaying the preceding prompt context', () => {
    const actor = { id: 'Lead.Expert', kind: 'sub', parentId: 'Lead', name: 'task', depth: 2 } as const;
    const base = { messages: [], systemPrompt: ['Native role and task contents'] };
    let current: string | undefined = 'revision 1: investigate';
    const release = installToolGate('goal-context', actor, (_name, _cwd, run, args) => run(...args), () => current);
    try {
      const first = appendNativeModelContext('goal-context', 'view', base);
      current = 'revision 2: implement';
      const next = appendNativeModelContext('goal-context', 'view', base);
      expect(first.systemPrompt).toEqual(['Native role and task contents', 'revision 1: investigate']);
      expect(next.systemPrompt).toEqual(['Native role and task contents', 'revision 2: implement']);
      current = undefined;
      expect(appendNativeModelContext('goal-context', 'view', base)).toBe(base);
      expect(appendNativeModelContext('unrelated-context', 'view', base)).toEqual({ messages: [],
        systemPrompt: ['Native role and task contents'] });
    } finally { release(); }
  });

  test('native jobs launched through a same-session bridge retain the outer author call', async () => {
    const actor = { id: 'Lead.Writer', kind: 'sub', parentId: 'Lead', name: 'task', depth: 2 } as const;
    const runner = { sessionId: 'native-bridge-sid', cwd: 'mount' };
    const manager = new AsyncJobManager({});
    const audit = new NativeJobAudit(manager, actor.id);
    const settle = Promise.withResolvers<string>();
    const release = installToolGate(runner.sessionId, actor, (_name, _cwd, run, args, _editMode, enclosing) => {
      if (args[0] === 'mounted-call') expect(enclosing).toBe('outer-call');
      return run(...args);
    });
    const inner = guardTool({ name: 'read', label: 'custom read', description: 'Starts an extension job', parameters: type({}),
      async execute(_call: string) {
        const shellCallId = nativeShellCall(runner.sessionId, 'mounted-call');
        const extension = manager.register('extension', 'extension writer', () => settle.promise,
          bindNativeJob(manager, 'extension', { ownerId: actor.id }));
        const externalAgent = manager.register('task', 'extension agent', () => settle.promise,
          bindNativeJob(manager, 'task', { ownerId: actor.id, agentId: 'external-writer' }));
        const shell = manager.register('bash', 'detached shell', () => settle.promise,
          { ownerId: actor.id, origin: 'shellChild', toolCallId: shellCallId });
        return { content: [], details: { extension, shell, externalAgent } };
      } }, runner, actor, true);
    const outer = guardTool({ name: 'bash', label: 'bash', description: 'Bridges to the mounted tool', parameters: type({}),
      async execute(_call: string) { return inner.execute('mounted-call'); } }, runner, actor);
    try {
      const after = audit.mark();
      const { details: { extension, shell, externalAgent } } = await outer.execute('outer-call');
      expect(new Set(audit.operationEvidence('outer-call', { ids: [] }, { after }).ids)).toEqual(new Set([extension, shell, externalAgent]));
      expect(audit.operationEvidence('mounted-call', { ids: [] }, { after }).ids).toEqual([]);
      expect(audit.operationEvidence('outer-call', { ids: [] }, { after }).terminal).toEqual([]);
      settle.resolve('done');
      await Promise.all([extension, shell, externalAgent].map(id => manager.getJob(id)!.promise));
      expect(audit.operationEvidence('outer-call', { ids: [] }, { after }).terminal)
        .toEqual(expect.arrayContaining([expect.objectContaining({ id: extension, status: 'completed' }),
          expect.objectContaining({ id: shell, status: 'completed' }), expect.objectContaining({ id: externalAgent, status: 'completed' })]));
    } finally {
      settle.resolve('done');
      release();
      audit.close();
      await manager.dispose();
    }
  });

  test('native job facts survive recent-row eviction and keep exact transfer ownership', async () => {
    const manager = new AsyncJobManager({});
    const expert = new NativeJobAudit(manager, 'Expert');
    const parent = new NativeJobAudit(manager, 'DeliveryLead');
    try {
      const completed = Array.from({ length: 6 }, (_, i) =>
        manager.publishCompleted('bash', `writer ${i}`, { text: 'done' }, { ownerId: 'Expert' }));
      const finish = Promise.withResolvers<string>();
      const live = manager.register('bash', 'transferred writer', () => finish.promise, { ownerId: 'Expert', toolCallId: 'opaque' });
      const pending = manager.getJob(live)!;
      const before = expert.operationEvidence('opaque', { ids: [...completed, live], owner: 'Expert', foregroundSuccess: true });
      expect(before.terminal?.length).toBe(6);
      expect(manager.transferJobs('Expert', 'DeliveryLead').map(job => job.id)).toEqual([live]);
      manager.evictCompletedJobs({ ownerId: 'Expert' });
      finish.resolve('done');
      await pending.promise;
      const after = parent.operationEvidence('opaque', before, { transferred: new Set([live]) });
      expect(after.terminal?.filter(fact => fact.owner === 'Expert')).toHaveLength(6);
      expect(after.terminal?.find(fact => fact.id === live)).toMatchObject({ owner: 'DeliveryLead', status: 'completed' });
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
    const coordinator = new NativeJobAudit(manager, 'DeliveryLead');
    const pending = Promise.withResolvers<string>();
    const lastWriter = Promise.withResolvers<string>();
    const callId = 'same-session-local-id';
    try {
      const root = (ownerId: string) => {
        const id = manager.register('bash', `root for ${ownerId}`, () => pending.promise, { ownerId, toolCallId: callId, origin: 'command' });
        const { generation } = manager.getJob(id)!;
        return { id, generation };
      };
      const a = root('BackendExpert');
      const b = root('FrontendExpert');
      const remembered = left.operationEvidence(callId, { ids: [a.id], foregroundSuccess: true });
      const other = right.operationEvidence(callId, { ids: [b.id], foregroundSuccess: true });
      expect(manager.transferJobs('BackendExpert', 'DeliveryLead').map(job => job.id)).toEqual([a.id]);
      expect(manager.transferJobs('FrontendExpert', 'DeliveryLead').map(job => job.id)).toEqual([b.id]);
      const fork = (parentJob: typeof a, result = pending.promise) => {
        const id = manager.register('bash', `child of ${parentJob.id}`, () => result,
          bindNativeJob(manager, 'bash', { origin: 'shellChild', parentJob }));
        return { id, generation: manager.getJob(id)!.generation };
      };
      const aa = fork(a);
      const aaa = fork(aa, lastWriter.promise);
      const bb = fork(b);
      const stale = manager.register('bash', 'stale parent generation', () => pending.promise, {
        ownerId: 'DeliveryLead', origin: 'shellChild', toolCallId: shellJobKey(a.id, b.generation),
      });
      const backend = coordinator.operationEvidence(callId, remembered, { transferred: new Set([a.id]) });
      const frontend = coordinator.operationEvidence(callId, other, { transferred: new Set([b.id]) });
      expect(backend.ids).toEqual([a.id, aa.id, aaa.id]);
      expect(frontend.ids).toEqual([b.id, bb.id]);
      expect(backend.generations?.[aaa.id]).toBe(aaa.generation);
      expect(backend.ids).not.toContain(stale);
      pending.resolve('other jobs drained');
      await Promise.all([a, b, aa, bb].map(job => manager.getJob(job.id)!.promise));
      const held = coordinator.operationEvidence(callId, backend, { transferred: new Set([a.id]) });
      expect(operationJobResult(held)).toBeUndefined();
      expect(held.terminal?.map(job => job.id)).toEqual([a.id, aa.id]);
      expect(operationJobResult(coordinator.operationEvidence(callId, frontend, { transferred: new Set([b.id]) }))).toBe(true);
      lastWriter.resolve('last transferred descendant drained');
      await manager.getJob(aaa.id)!.promise;
      const released = coordinator.operationEvidence(callId, held, { transferred: new Set([a.id]) });
      expect(released.generations?.[aaa.id]).toBe(aaa.generation);
      expect(released.terminal?.find(job => job.id === aaa.id)).toMatchObject({
        id: aaa.id, owner: 'DeliveryLead', status: 'completed', endTime: expect.any(Number),
      });
      expect(operationJobResult(released)).toBe(true);
    } finally {
      pending.resolve('done');
      lastWriter.resolve('done');
      left.close();
      right.close();
      coordinator.close();
      await manager.dispose();
    }
  });

  test('an earlier native task completion with the same member and reused job ID cannot settle a later request', async () => {
    const ownerId = 'DispatchLead';
    const agentId = `${ownerId}.BuildDocs`;
    const manager = new AsyncJobManager({});
    const audit = new NativeJobAudit(manager, ownerId);
    const finish = Promise.withResolvers<string>();
    try {
      const oldId = manager.register('task', 'Old request', async () => 'done', { ownerId, agentId, toolCallId: 'old-call' });
      const old = manager.getJob(oldId)!;
      await old.promise;
      expect(audit.taskForCall(agentId, 'new-call')).toBeUndefined();
      expect(manager.evictCompletedJobs({ ownerId })).toBe(1);
      const freshId = manager.register('task', 'Next request', () => finish.promise, { id: oldId, ownerId, agentId, toolCallId: 'new-call' });
      const fresh = manager.getJob(freshId)!;
      expect(freshId).toBe(oldId);
      expect(fresh.generation).not.toBe(old.generation);
      expect(audit.taskForCall(agentId, 'old-call')).toMatchObject({ id: oldId, generation: old.generation, endTime: expect.any(Number) });
      expect(audit.taskForCall(agentId, 'new-call')).toMatchObject({ id: freshId, generation: fresh.generation, endTime: undefined });
      finish.resolve('done');
      await fresh.promise;
      expect(audit.taskForCall(agentId, 'new-call')).toMatchObject({ id: freshId, generation: fresh.generation, endTime: expect.any(Number) });
    } finally {
      finish.resolve('done');
      audit.close();
      await manager.dispose();
    }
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
