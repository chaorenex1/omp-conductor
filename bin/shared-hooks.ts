import { plugin } from 'bun';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { withSharedApproval } from '../src/host/approval.ts';
import { registerNativeJobs } from '../src/host/boundary.ts';
import { bindMountedLanguageDrain, mountedLanguageDisposer } from '../src/host/mounted-lsp.ts';
import { bindNativePoolDrain, bindRouteReviver, carryNativeTaskItem, conductorRoutesIsolation, guardRouteStartup, identifyNativeTask,
  managedNativeTask, nativeDispatchName, prepareNativeTaskJob, rememberNativeRoleSession, routedPrompt, routeSubprocess,
  routeWorker, stageNativeTaskItems, validateNativePoolWorker, withNativeWorkspaceShutdown } from '../src/host/route.ts';

// Workers have their own module loader; install the routing hooks before their service imports.
globalThis.Worker = new Proxy(globalThis.Worker, {
  construct(WorkerClass, args, newTarget) {
    const [entry, options] = args;
    if (options?.argv?.includes('__omp_worker_subagent') || /[/\\]subagent-worker-entry\.ts$/.test(String(entry))) {
      const preload = options?.preload;
      const paths = typeof preload === 'string' ? [preload] : preload ?? [];
      if (!paths.includes(import.meta.path)) args[1] = { ...options, preload: [...paths, import.meta.path] };
    }
    return Reflect.construct(WorkerClass, args, newTarget);
  },
});

const executorModule = import.meta.resolveSync('@oh-my-pi/pi-coding-agent/task/executor');
const executor = executorModule.startsWith('file:') ? fileURLToPath(executorModule) : executorModule;
const toolWrapper = import.meta.resolveSync('@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper');
const extensionRunner = import.meta.resolveSync('@oh-my-pi/pi-coding-agent/extensibility/extensions/runner');
const nativeSource = (specifier: string) => {
  const path = import.meta.resolveSync(`@oh-my-pi/pi-coding-agent/${specifier}`);
  return path.startsWith('file:') ? fileURLToPath(path) : path;
};
const structuredSubagent = nativeSource('task/structured-subagent');
const nativeTask = nativeSource('task/index');
const taskSettings = nativeSource('task/settings');
const workpool = nativeSource('task/workpool');
const asyncJobsRemote = nativeSource('thread/services/async-jobs-remote');
const asyncJobs = nativeSource('thread/services/async-jobs');
const asyncJobsProtocol = nativeSource('thread/services/async-jobs-protocol');
const jobManager = nativeSource('async/job-manager');
const agentSession = nativeSource('session/agent-session');
const lspClient = nativeSource('lsp/client');
const agentThreadsModule = import.meta.resolveSync('@oh-my-pi/pi-coding-agent/thread/services/agents');
const agentThreads = agentThreadsModule.startsWith('file:') ? fileURLToPath(agentThreadsModule) : agentThreadsModule;
const agentLifecycleModule = import.meta.resolveSync('@oh-my-pi/pi-coding-agent/registry/agent-lifecycle');
const agentLifecycle = agentLifecycleModule.startsWith('file:') ? fileURLToPath(agentLifecycleModule) : agentLifecycleModule;
const remoteAgentsModule = import.meta.resolveSync('@oh-my-pi/pi-coding-agent/thread/services/agents-remote');
const remoteAgents = remoteAgentsModule.startsWith('file:') ? fileURLToPath(remoteAgentsModule) : remoteAgentsModule;
const original = (id: string) => JSON.stringify(`${id}?conductor-shared-original`);

function nativePathFilter(source: string) {
  // Match the resolved file before Bun calls onLoad. A suffix shared by an
  // unrelated module cannot decline loading by returning undefined.
  const absolute = source.split(/[/\\]/).map(segment => segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[/\\\\]');
  return new RegExp(`^${absolute}$`);
}

function replaceNative(source: string, patches: readonly (readonly [string, string])[], boundary: string) {
  for (const [anchor, replacement] of patches) {
    const index = source.indexOf(anchor);
    if (index < 0 || source.indexOf(anchor, index + anchor.length) >= 0) {
      throw new Error(`Unsupported OMP ${boundary}; the known Conductor boundary is unavailable.`);
    }
    source = source.slice(0, index) + replacement + source.slice(index + anchor.length);
  }
  return source;
}
plugin({
  name: 'conductor-shared-native',
  setup(build) {
    // Keep the executor/SDK cycle synchronous. Bind at the native prompt
    // builder, before rendering any role, task, or context text.
    build.module('conductor-shared-boundaries', () => ({ loader: 'object',
      exports: { bindMountedLanguageDrain, bindNativePoolDrain, bindRouteReviver, carryNativeTaskItem, conductorRoutesIsolation, guardRouteStartup,
        identifyNativeTask, managedNativeTask, mountedLanguageDisposer, nativeDispatchName, prepareNativeTaskJob, registerNativeJobs,
        rememberNativeRoleSession, routedPrompt, routeSubprocess, routeWorker, stageNativeTaskItems, validateNativePoolWorker,
        withNativeWorkspaceShutdown, withSharedApproval } }));
    build.onLoad({ filter: nativePathFilter(structuredSubagent) }, ({ path }) => {
      const contents = replaceNative(readFileSync(path, 'utf8'), [
        ['export interface StructuredSubagentRequest {', 'export interface StructuredSubagentRequest {\nconductorTaskParams?: object;\nconductorPoolWorker?: boolean;'],
        ['const isIsolated = request.isolation?.requested === true;', `const isIsolated = request.isolation?.requested === true &&
          !conductorRoutesIsolation(request.session.sessionManager?.getSessionId(), request.invocationKind);`],
        ['const baseOptions = buildExecutorOptions(request, policy, lease, id);', `const baseOptions = buildExecutorOptions(request, policy, lease, id);
          identifyNativeTask(baseOptions, request, policy, request.conductorTaskParams, request.conductorPoolWorker);`],
      ], 'structured task identity');
      return { loader: 'ts', contents: `${contents}\nimport { conductorRoutesIsolation, identifyNativeTask } from 'conductor-shared-boundaries';` };
    });
    build.onLoad({ filter: nativePathFilter(workpool) }, ({ path }) => {
      const contents = replaceNative(readFileSync(path, 'utf8'), [
        ['identity: { id: agent.id },', 'identity: { id: agent.id },\nconductorPoolWorker: !this.freshAgents,'],
        ['result = await runSubagentFollowUpTurn({', `const conductorGeneration = await validateNativePoolWorker(
            this.session.sessionManager?.getSessionId(), this.ownerId, agent.id);
          result = await runSubagentFollowUpTurn({ conductorGeneration,`],
        ['this.#poolJobStarted = true;', `const conductorDrain = bindNativePoolDrain(this.session.sessionManager?.getSessionId(), this.ownerId, manager);
          this.#poolJobStarted = true;`],
        ['manager.consumeJobResults(batchIds);', `if (conductorDrain) await conductorDrain(new Set(this.batches.map(batch => batch.agentId)));
          manager.consumeJobResults(batchIds);`],
      ], 'eval workpool generation and drain');
      return { loader: 'ts', contents: `${contents}\nimport { bindNativePoolDrain, validateNativePoolWorker } from 'conductor-shared-boundaries';` };
    });
    // Main → coordinator → expert needs two generations. Change only the
    // default so project, profile, CLI and live settings keep native precedence.
    build.onLoad({ filter: nativePathFilter(taskSettings) }, ({ path }) => {
      const depth = 'id: "task.maxRecursionDepth",\n\tprotocolDefault: ["rpc", "acp"],\n\ttype: "number",\n\tdefault: ';
      return { loader: 'ts', contents: replaceNative(readFileSync(path, 'utf8'),
        [[`${depth}1,`, `${depth}2,`]], 'task recursion default') };
    });
    build.onLoad({ filter: nativePathFilter(nativeTask) }, ({ path }) => {
      const contents = replaceNative(readFileSync(path, 'utf8'), [
        ['this.#outputManager().allocate(spawn.name?.trim() || generateTaskName())',
          'this.#outputManager().allocate(nativeDispatchName(this.session.sessionManager?.getSessionId(), spawn.name?.trim() || generateTaskName()))'],
        ['outputManager.allocate(item.name?.trim() || generateTaskName())',
          'outputManager.allocate(nativeDispatchName(this.session.sessionManager?.getSessionId(), item.name?.trim() || generateTaskName()))'],
        ['this.#discoveredAgents = discoveredAgents;', `this.#discoveredAgents = discoveredAgents;
          rememberNativeRoleSession(session.sessionManager?.getSessionId(), session);`],
        ['isolationEnabled,\n\t\t\tbatchEnabled: this.#isBatchEnabled(),', `isolationEnabled: isolationEnabled &&
            !managedNativeTask(this.session.sessionManager?.getSessionId()),
          batchEnabled: this.#isBatchEnabled(),`],
        ['const isolationEnabled = cfgTaskIsolationEnabled.get(this.session.settings);', `const isolationEnabled =
          !managedNativeTask(this.session.sessionManager?.getSessionId()) && cfgTaskIsolationEnabled.get(this.session.settings);`],
        // A streamed spawn can enter its workspace before dispatch registers the
        // background job. Carry its identity through OMP's actual adopted run.
        ['readonly #launcher: TaskLauncher = {', `readonly #streamItems = new WeakMap<TaskParams, TaskItem>();
          readonly #launcher: TaskLauncher = {`],
        ['return typeof plan === "string" ? undefined : plan.spawns;', `if (typeof plan === "string") return undefined;
          if (managedNativeTask(this.session.sessionManager?.getSessionId())) {
            plan.spawns.forEach((spawn, i) => this.#streamItems.set(spawn, plan.items[i]!));
          }
          return plan.spawns;`],
        ['blocking = (await this.#resolveSpawnPreflight(spawn)).effectiveAgent.blocking === true;', `const policy = await this.#resolveSpawnPreflight(spawn);
          blocking = policy.effectiveAgent.blocking === true;
          const source = this.#streamItems.get(spawn);
          if (source) {
            const item = { ...source };
            stageNativeTaskItems(this.session.sessionManager?.getSessionId(), toolCallId, [item], [policy],
              spawnAssignment, undefined, index, spawn.context);
            carryNativeTaskItem(item, spawn);
          }`],
        ['return this.#launch({ toolCallId, params: spawn, index, agentId, detached });', `const run = this.#launch({ toolCallId, params: spawn, index, agentId, detached });
          carryNativeTaskItem(spawn, run);
          return run;`],
        ['const spawn: TaskParams = { agent: item.agent?.trim() || defaultAgent };', `const spawn: TaskParams = { agent: item.agent?.trim() || defaultAgent };
          carryNativeTaskItem(item, spawn);`],
        ['const spawnItems = plan.items;\n\t\tconst normalizedSpawnParams = spawnItems.map(item => spawnParamsFor(params, item, defaultAgent));',
          `// Batch input can be reused by overlapping native calls. Give each dispatch its own item keys.
          const spawnItems = params.tasks && managedNativeTask(this.session.sessionManager?.getSessionId())
            ? plan.items.map(item => ({ ...item })) : plan.items;
          const normalizedSpawnParams = plan.spawns;`],
        ['const policies = preflights.map(preflight => preflight.policy!);', `const policies = preflights.map(preflight => preflight.policy!);
          stageNativeTaskItems(this.session.sessionManager?.getSessionId(), toolCallId, spawnItems, policies,
            spawnAssignment, onUpdate && (text => { onUpdate({ content: [{ type: "text", text }] }); }),
            undefined, batchEnabled ? params.context : undefined);`],
        ['deliveryGroup: options.deliveryGroup,\n\t\t\t\twidgetInputs:', `deliveryGroup: options.deliveryGroup,
          ...(managedNativeTask(this.session.sessionManager?.getSessionId()) ? { toolCallId } : {}),
          widgetInputs:`],
        ['const jobId = manager.register(\n\t\t\t"task",\n\t\t\tagentId,', `const conductorRequest = prepareNativeTaskJob(spawnParams, agentId, run);
          const registerConductorTask = () => manager.register("task", agentId,`],
        ['index: spawnIndex,\n\t\t\t\tparentToolCallId:', 'index: spawnIndex,\n\t\t\t\tconductorTaskParams: params,\n\t\t\t\tparentToolCallId:'],
        ['// A spawn that ends without ever registering its agent', `let jobId: string;
          try { jobId = registerConductorTask(); }
          catch (error) { conductorRequest?.(undefined); throw error; }
          conductorRequest?.(manager.getJob(jobId));
          // A spawn that ends without ever registering its agent`],
      ], 'authorized task items and job identity');
      return { loader: 'ts', contents: `${contents}\nimport { carryNativeTaskItem, managedNativeTask, nativeDispatchName, prepareNativeTaskJob, rememberNativeRoleSession, stageNativeTaskItems } from 'conductor-shared-boundaries';` };
    });
    build.onLoad({ filter: nativePathFilter(lspClient) }, ({ path }) => {
      // Bind the host's own per-worker registry; importing a second client module
      // would not see the native tool's running servers.
      const contents = replaceNative(readFileSync(path, 'utf8'), [
        ['function tunnelTransport(', 'const conductorMuxExits = new WeakSet<Promise<number>>();\nfunction tunnelTransport('],
        ['serverExit = parseMuxServerExit(Buffer.concat(tail).toString("utf-8"));', `serverExit = parseMuxServerExit(Buffer.concat(tail).toString("utf-8"));
          if (serverExit) conductorMuxExits.add(exited.promise);`],
        ['postmortem.register("lsp-shutdown", () => shutdownAll());', `postmortem.register("lsp-shutdown", () => shutdownAll());
          bindMountedLanguageDrain(async (cwd: string) => {
            const root = path.resolve(cwd);
            const matches = (client: { cwd: string }) => pathIsWithinLexical(root, path.resolve(client.cwd));
            await Promise.allSettled(Array.from(clientLocks.values()).filter(matches).map(pending => pending.promise));
            const scoped = Array.from(clients.values()).filter(matches);
            const stopped = await Promise.allSettled(scoped.map(async client => {
              if (!client.proc.sharedMux) return shutdownClientInstance(client);
              // A mux shutdown/exit only closes the client link. Keep the link
              // open until the owned server exits and notifies this client.
              await sendNotification(client, MUX_RESTART_METHOD, undefined, AbortSignal.timeout(EXIT_TIMEOUT_MS));
              return await waitForExit(client, EXIT_TIMEOUT_MS) && conductorMuxExits.has(client.proc.exited);
            }));
            const busy = scoped.filter((_, i) => stopped[i]?.status !== "fulfilled" || !stopped[i].value);
            if (busy.length) throw new Error("Mounted language servers did not stop: " + busy.map(client => client.config.command).join(", "));
          });`],
      ], 'mounted language registry');
      return { loader: 'ts', contents: `${contents}\nimport { bindMountedLanguageDrain } from 'conductor-shared-boundaries';` };
    });
    build.onLoad({ filter: nativePathFilter(agentSession) }, ({ path }) => {
      const contents = replaceNative(readFileSync(path, 'utf8'), [
        ['try {\n\t\t\tawait emitSessionShutdownEvent(this.#extensionRunner);', `let conductorEvalCleanup: Promise<void> | undefined;
          const conductorShutdownSid = this.sessionManager.getSessionId();
          const conductorLanguageCleanup = mountedLanguageDisposer(conductorShutdownSid);
          try {
            await withNativeWorkspaceShutdown(conductorShutdownSid, () => conductorEvalCleanup ??= (async () => {
              releaseShellSessions(conductorShutdownSid);
              await this.#eval.disposeKernels();
            })(), () => emitSessionShutdownEvent(this.#extensionRunner));`],
        ['\n\t\t\tthis.#eval.disposeKernels(),', '\n\t\t\tconductorEvalCleanup ?? this.#eval.disposeKernels(),'],
        ['await Promise.all([drainAbortedShells(this.sessionManager.getSessionId()), this.#bash.drainCancelled()]);', `
          await Promise.all([drainAbortedShells(this.sessionManager.getSessionId()), this.#bash.drainCancelled()]);
          if (conductorLanguageCleanup) {
            const close = () => conductorLanguageCleanup.release().catch(error => {
              logger.warn("Mounted language session cleanup failed", { error: String(error) });
            });
            if (drained) await close();
            else {
              // A parked session can reattach under the same SID before this run
              // quiesces. Drop only the SID lookup; retain the old root reference.
              conductorLanguageCleanup.detach();
              void this.agent.waitForIdle().then(() => this.#drainInFlightEventHandlers()).then(close, error => {
                logger.warn("Mounted language session did not confirm native tool quiescence", { error: String(error) });
              });
            }
          }`],
      ], 'native session disposal');
      return { loader: 'ts', contents: `${contents}\nimport { mountedLanguageDisposer, withNativeWorkspaceShutdown } from 'conductor-shared-boundaries';` };
    });
    build.onLoad({ filter: nativePathFilter(agentLifecycle) }, ({ path }) => {
      // Native adoption survives loss of a reviver. A Conductor attempt may
      // stay current only with an exact warm reviver, never cold replay.
      const contents = replaceNative(readFileSync(path, 'utf8'), [
        ['onReviverDropped: opts.onReviverDropped,',
          'onReviverDropped: opts.onReviverDropped,\nconductorWarmRoute: opts.conductorWarmRoute === true,'],
        ['has(id: string, expected?: AgentRefExpectation): boolean {', `hasConductorWarmReviver(id: string, expected: AgentRef): boolean {
          const adopted = this.#adopted.get(id);
          return adopted?.conductorWarmRoute === true && adopted.ref === expected && !!adopted.revive;
        }
        has(id: string, expected?: AgentRefExpectation): boolean {`],
        ['if (coldAdopted && this.#adopted.get(id) === adoption) {', `if (adoption.conductorWarmRoute) this.forgetReviver(id, revive);
          if (coldAdopted && this.#adopted.get(id) === adoption) {`],
      ], 'agent lifecycle');
      return { loader: 'ts', contents };
    });
    build.onLoad({ filter: nativePathFilter(remoteAgents) }, ({ path }) => {
      return { loader: 'ts', contents: replaceNative(readFileSync(path, 'utf8'), [
        ['has: "callSync",', 'has: "callSync",\nhasConductorWarmReviver: "callSync",'],
      ], 'remote agent lifecycle') };
    });
    build.onLoad({ filter: nativePathFilter(agentThreads) }, ({ path }) => {
      const contents = replaceNative(readFileSync(path, 'utf8'), [
        ['const revivers = this.#revivers;', `const revivers = this.#revivers;
          const releaseConductorWorker = "conductorWarmRoute" in opts && opts.conductorWarmRoute === true
            ? peer.retain?.() : undefined;`],
        ['revivers.delete(entry);', 'revivers.delete(entry);\nreleaseConductorWorker?.();'],
        ['has: (lifecycle, id, expected) => lifecycle.has(id, expected),',
          'has: (lifecycle, id, expected) => lifecycle.has(id, expected),\nhasConductorWarmReviver: (lifecycle, id, expected) => lifecycle.hasConductorWarmReviver(id, expected),'],
      ], 'worker agent lifecycle');
      return { loader: 'ts', contents };
    });
    build.onLoad({ filter: nativePathFilter(executor) }, ({ path }) => {
      const source = replaceNative(readFileSync(path, 'utf8'), [
        ['export async function runSubprocess(', 'async function conductorRunSubprocess('],
        ['ownerId,\n\t\t\t\t\t\twidgetInputs: createTaskWidgetInputs({',
          'ownerId,\n\t\t\t\t\t\ttoolCallId: `conductor-wake:${AgentRegistry.global().get(id)?.generation ?? -1}`,\n\t\t\t\t\t\twidgetInputs: createTaskWidgetInputs({'],
        ['export interface FollowUpTurnOptions {', 'export interface FollowUpTurnOptions {\nconductorGeneration?: number;'],
        ['const session = await AgentLifecycleManager.global().ensureLive(options.id);',
          `assertConductorFollowUpRef(options);
          const session = await AgentLifecycleManager.global().ensureLive(options.id);
          assertConductorFollowUpRef(options);`],
        ['return driveFollowUpTurn(options, await ensureLocalLive(options.id), startTime);',
          `assertConductorFollowUpRef(options);
          const local = await ensureLocalLive(options.id);
          assertConductorFollowUpRef(options);
          return driveFollowUpTurn(options, local, startTime);`],
        ['export function runSubagentRunRequest(', 'function conductorRunWorker('],
        ['const inputs = spec.prompt;', `const inputs = spec.prompt;
          const conductorPrompt = routedPrompt(inputs.id, inputs.cwd);`],
        ['return [...defaultPrompt, subagentPrompt];', `return conductorPrompt
          ? [...defaultPrompt, subagentPrompt, conductorPrompt]
          : [...defaultPrompt, subagentPrompt];`],
        ['reviveSession = createWarmSubagentReviver(reviveCapture);',
          'reviveSession = bindRouteReviver(createWarmSubagentReviver(reviveCapture), runRef, options);'],
        ['reviveSession: AgentReviver | null;', 'reviveSession: AgentReviver | null;\nconductorWarmRoute?: boolean;'],
        ['revive: args.reviveSession ?? undefined,', 'revive: args.reviveSession ?? undefined,\nconductorWarmRoute: args.conductorWarmRoute,'],
        ['keepAlive: options.keepAlive !== false,',
          'keepAlive: options.keepAlive !== false && (!("conductorRoute" in options) || reviveSession !== null || options.conductorPoolWorker === true),'],
        ['reviveSession,\n\t\t\t\t\tcleanupDeadlineAt,',
          'reviveSession,\nconductorWarmRoute: "conductorRoute" in options && options.keepAlive === true && reviveSession !== null,\ncleanupDeadlineAt,'],
        ['let revived: AgentSession;', 'let revived: AgentSession | undefined;'],
        ['await replayRevivedAgentStart(revived);\n\t\t} finally {', `await replayRevivedAgentStart(revived);
          } catch (error) {
            if (guardRouteStartup(id)) {
              if (revived) await revived.dispose();
              else await reopened.close();
            }
            throw error;
          } finally {`],
        // The focused view reads shared context from session_init. Like native
        // worktrees, routed mounts cannot be reopened by a cold revival.
        ['isolated: worktree !== undefined || undefined,',
          'isolated: "conductorRoute" in options || worktree !== undefined || undefined,'],
      ], 'task executor');
      return { loader: 'ts', contents: `${source}
        import { bindRouteReviver, guardRouteStartup, routedPrompt, routeSubprocess, routeWorker } from 'conductor-shared-boundaries';
        function assertConductorFollowUpRef(options: FollowUpTurnOptions) {
          if (options.conductorGeneration !== undefined &&
              AgentRegistry.global().get(options.id)?.generation !== options.conductorGeneration) {
            throw new Error("The original delegated workpool worker is no longer current.");
          }
        }
        export function runSubprocess(options: ExecutorOptions) { return routeSubprocess(conductorRunSubprocess, options); }
        export function runSubagentRunRequest(request: SubagentRunRequest) { return routeWorker(conductorRunWorker, request); }
      ` };
    });
    build.module(extensionRunner, () => ({ loader: 'js', contents: `
      export * from ${original(extensionRunner)};
      import { ExtensionRunner as Native } from ${original(extensionRunner)};
      import { guardRouteStartup, registerNativeJobs } from 'conductor-shared-boundaries';
      export class ExtensionRunner extends Native {
        #checkStartup;
        constructor(...args) {
          super(...args);
          this.#checkStartup = guardRouteStartup(args[9]?.id);
          if (this.#checkStartup || (args[9]?.kind ?? 'main') === 'main' && process.env.OMP_CONDUCTOR_ROOT) {
            registerNativeJobs(this, args[8]?.manager);
          }
        }
        emit(event) {
          const result = super.emit(event);
          if (event.type !== 'session_start' || !this.#checkStartup) return result;
          return result.then(value => {
            this.#checkStartup(this.sessionId);
            return value;
          });
        }
      }
    ` }));
    build.onLoad({ filter: nativePathFilter(asyncJobsRemote) }, ({ path }) => {
      const contents = replaceNative(readFileSync(path, 'utf8'), [
        ['getJob(id: string): AsyncJob | undefined {', `observeConductorSettlement(id: string, generation: number, ownerId: string) {
          return this.#remote.call("observeConductorSettlement", id, generation, ownerId);
        }
        onConductorJobChanged(ownerId: string, listener: (job: ConductorJobFact) => void) {
          return localUnsubscribe(this.#remote.callSync("onConductorJobChanged", ownerId, listener));
        }
        getJob(id: string): AsyncJob | undefined {`],
      ], 'remote async job identity');
      return { loader: 'ts', contents: `${contents}\nimport type { ConductorJobFact } from './async-jobs-protocol';` };
    });
    build.onLoad({ filter: nativePathFilter(asyncJobsProtocol) }, ({ path }) => {
      return { loader: 'ts', contents: replaceNative(readFileSync(path, 'utf8'), [
        ['export interface AsyncJobWire {', `export type ConductorJobFact = Pick<AsyncJobWire,
          "id" | "ownerId" | "generation" | "type" | "status" | "endTime" | "agentId" | "toolCallId" | "origin"> & { settled?: true };
        export interface AsyncJobWire {`],
        ['getJob: RpcMethod<[id: string], AsyncJobWire | undefined>;',
          `getJob: RpcMethod<[id: string], AsyncJobWire | undefined>;
          onConductorJobChanged: RpcMethod<[ownerId: string, listener: WireCallback<[ConductorJobFact]>], WireUnsubscribe>;
          observeConductorSettlement: RpcMethod<[id: string, generation: number, ownerId: string],
            Pick<AsyncJobWire, "id" | "ownerId" | "generation" | "status" | "endTime"> | undefined>;`],
      ], 'native job control RPC contract') };
    });
    build.onLoad({ filter: nativePathFilter(asyncJobs) }, ({ path }) => {
      return { loader: 'ts', contents: replaceNative(readFileSync(path, 'utf8'), [
        ['onJobsChanged: (manager, listener, ids) =>', `onConductorJobChanged: (manager, ownerId, listener) =>
          subscriptions.track(threadId, manager.onConductorJobChanged(ownerId, fact => ignoreSettle(listener(fact)))),
        onJobsChanged: (manager, listener, ids) =>`],
        ['cancel: (manager, id, filter) => manager.cancel(id, filter),',
          `cancel: (manager, id, filter) => manager.cancel(id, filter),
          observeConductorSettlement: async (manager, id, generation, ownerId) => {
            const job = manager.getJob(id);
            if (!job || job.type !== "task" || job.generation !== generation || job.ownerId !== ownerId) return;
            await job.promise;
            if (job.status !== "running" && job.endTime !== undefined) {
              return { id, generation, ownerId, status: job.status, endTime: job.endTime };
            }
          },`],
      ], 'native job control RPC dispatch') };
    });
    build.onLoad({ filter: nativePathFilter(jobManager) }, ({ path }) => {
      const contents = replaceNative(readFileSync(path, 'utf8'), [
        ['export interface AsyncJobFilter {', 'export interface AsyncJobFilter {\nconductorGeneration?: number;\nconductorOwnerGeneration?: number;'],
        ['readonly #usedAutoIds = new Set<string>();', 'readonly #usedAutoIds = new Set<string>();\nreadonly #conductorJobListeners = new Set<(id: string, job?: AsyncJob, settled?: true) => void>();'],
        ['#notifyJobsChanged(jobId: string): void {', `onConductorJobChanged(ownerId: string, listener: (fact: ConductorJobFact) => void): () => void {
          const previous = new Map<string, ConductorJobFact>();
          const notify = (id: string, job?: AsyncJob, settled?: true) => {
            if (!job || job.ownerId !== ownerId || job.foreground) { previous.delete(id); return; }
            const saved = previous.get(id);
            if (saved?.generation === job.generation && (saved.settled ||
                saved.status === job.status && saved.endTime === job.endTime && !settled)) return;
            const fact = { id, ownerId, generation: job.generation, type: job.type, status: job.status, settled,
              endTime: job.endTime, agentId: job.agentId, toolCallId: job.toolCallId, origin: job.origin };
            previous.set(id, fact);
            listener(fact);
          };
          this.#conductorJobListeners.add(notify);
          return () => { this.#conductorJobListeners.delete(notify); previous.clear(); };
        }

        #notifyConductorJobChanged(id: string, job?: AsyncJob, settled?: true): void {
          for (const listener of this.#conductorJobListeners) {
            try { listener(id, job, settled); }
            catch (error) { logger.warn("Conductor job lifecycle listener failed", { jobId: id, error: String(error) }); }
          }
        }

        #notifyJobsChanged(jobId: string): void {
          if (this.#conductorJobListeners.size) this.#notifyConductorJobChanged(jobId, this.#jobs.get(jobId));`],
        ['if (this.#releasedForegroundJobs.has(id)) this.#discardForegroundJob(id);', `this.#notifyConductorJobChanged(id, job, true);
          if (this.#releasedForegroundJobs.has(id)) this.#discardForegroundJob(id);`],
        ['if (filter && job.ownerId !== filter.ownerId) return false;\n\t\tif (job.status !== "running") return false;',
          `if (filter && job.ownerId !== filter.ownerId) return false;
          if (filter?.conductorGeneration !== undefined && job.generation !== filter.conductorGeneration) return false;
          if (filter?.conductorOwnerGeneration !== undefined &&
              !this.#conductorOwnerIsCurrent(filter.ownerId, filter.conductorOwnerGeneration)) return false;
          if (job.status !== "running") return false;`],
        ['moved.push({ id: job.id, label: job.label, deadlineAt: job.deadlineAt, observeOnly: job.holdsRun === false });',
          'moved.push({ id: job.id, generation: job.generation, label: job.label, deadlineAt: job.deadlineAt, observeOnly: job.holdsRun === false });'],
        ['getJob(id: string): AsyncJob | undefined {', `#conductorOwnerIsCurrent(ownerId: string | undefined, generation: number): boolean {
          const owner = ownerId === undefined ? undefined : AgentRegistry.global().get(ownerId);
          return owner?.generation === generation && !!owner.session && owner.status !== "aborted";
        }
        getJob(id: string): AsyncJob | undefined {`],
      ], 'authoritative native job generation');
      return { loader: 'ts', contents: `${contents}\nimport { AgentRegistry } from '../registry/agent-registry';\nimport type { ConductorJobFact } from '../thread/services/async-jobs-protocol';` };
    });
    build.module(toolWrapper, () => ({ loader: 'js', contents: `
      export * from ${original(toolWrapper)};
      import { ExtensionToolWrapper as Native } from ${original(toolWrapper)};
      import { withSharedApproval } from 'conductor-shared-boundaries';
      export class ExtensionToolWrapper extends Native {
        constructor(tool, runner, agent) {
          super(tool, withSharedApproval(runner, agent), agent);
        }
      }
    ` }));
  },
});