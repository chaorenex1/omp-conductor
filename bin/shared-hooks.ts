import { plugin } from 'bun';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { withSharedApproval } from '../src/host/approval.ts';
import { appendNativeModelContext, authorizeNativeProcWrite, bindNativeJob, bindNativeJobRun, bindNativeProcProtocol,
  bindNativeSkillProtocol, guardTool, nativeExtensionAgentOperation, nativeIrcGeneration, nativeShellCall,
  nativeSkillReadPath, openNativeEvalCell, registerNativeJobs, withNativeEvalCell } from '../src/host/boundary.ts';
import { bindNativePoolDrain, bindNativeRolePolicy, bindRouteReviver, captureNativeInput, guardRouteStartup, identifyNativeTask, managedNativeTask,
  nativeSkillInput, nativeTaskJobCall, pinNativeRoles, prepareNativeTaskJob, rememberNativeRoleSession, routedPrompt, routeSubprocess, routeWorker,
  validateNativePoolWorker } from '../src/host/route.ts';

// Workers have their own module loader. Install the same native gates before
// their service imports, leaving unrelated Worker entry points untouched.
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
const sharedExtension = fileURLToPath(new URL('../src/host/extension.ts', import.meta.url));
const ircBusModule = import.meta.resolveSync('@oh-my-pi/pi-coding-agent/irc/bus');
const ircBus = ircBusModule.startsWith('file:') ? fileURLToPath(ircBusModule) : ircBusModule;
const nativeSource = (specifier: string) => {
  const path = import.meta.resolveSync(`@oh-my-pi/pi-coding-agent/${specifier}`);
  return path.startsWith('file:') ? fileURLToPath(path) : path;
};
const ircMessaging = nativeSource('irc/messaging');
const structuredSubagent = nativeSource('task/structured-subagent');
const sdk = nativeSource('sdk');
const nativeTask = nativeSource('task/index');
const nativeTaskTypes = nativeSource('task/types');
const evalTool = nativeSource('tools/eval');
const evalToolBridge = nativeSource('eval/js/tool-bridge');
const evalAgentBridge = nativeSource('eval/agent-bridge');
const workpool = nativeSource('task/workpool');
const extensionAgentRun = nativeSource('extensibility/extensions/agent-run');
const asyncJobsRemote = nativeSource('thread/services/async-jobs-remote');
const asyncJobs = nativeSource('thread/services/async-jobs');
const asyncJobsProtocol = nativeSource('thread/services/async-jobs-protocol');
const jobManager = nativeSource('async/job-manager');
const jobControl = nativeSource('async/job-control');
const waitDetails = nativeSource('tools/details/wait');
const procProtocol = nativeSource('internal-urls/proc-protocol');
const shellJobController = nativeSource('exec/shell-job-controller');
const agentSession = nativeSource('session/agent-session');
const skills = nativeSource('extensibility/skills');
const skillProtocol = nativeSource('internal-urls/skill-protocol');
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
      exports: { appendNativeModelContext, bindNativeJob, bindNativeJobRun, bindNativePoolDrain, bindNativeRolePolicy, bindRouteReviver,
        captureNativeInput, guardRouteStartup, guardTool, identifyNativeTask, managedNativeTask, nativeExtensionAgentOperation,
        nativeIrcGeneration, nativeShellCall, nativeSkillInput, nativeTaskJobCall, openNativeEvalCell, pinNativeRoles, prepareNativeTaskJob, registerNativeJobs,
        rememberNativeRoleSession, routedPrompt, routeSubprocess, routeWorker, validateNativePoolWorker, withNativeEvalCell, withSharedApproval,
        authorizeNativeProcWrite, bindNativeProcProtocol, bindNativeSkillProtocol, nativeSkillReadPath } }));
    build.onLoad({ filter: nativePathFilter(procProtocol) }, ({ path }) => {
      const contents = replaceNative(readFileSync(path, 'utf8'), [
        ['const settledAtEntry = manager ? settledJobIds(manager, ownerId) : undefined;', `const settledAtEntry = manager ? settledJobIds(manager, ownerId) : undefined;
          const exactJobCancellation = authorizeNativeProcWrite(url, id, action, content, context);
          if (exactJobCancellation) {
            const result = await executeCancel(session, manager!, ownerId, [id], {
              startedAtMs: callStartedAt, settledAtEntry, exactJob: exactJobCancellation,
            });
            return { content: result.content, details: { proc: result.details } };
          }`],
      ], 'direct native job control protocol');
      return { loader: 'ts', contents: `${contents}\nimport { authorizeNativeProcWrite, bindNativeProcProtocol } from 'conductor-shared-boundaries';\nbindNativeProcProtocol();` };
    });
    build.onLoad({ filter: nativePathFilter(waitDetails) }, ({ path }) => {
      return { loader: 'ts', contents: replaceNative(readFileSync(path, 'utf8'), [
        ['export type CancelStatus = "cancelled" | "not_found" | "already_completed";',
          'export type CancelStatus = "cancel_requested" | "cancelled" | "not_found" | "already_completed";'],
      ], 'native cancellation receipt status') };
    });
    build.onLoad({ filter: nativePathFilter(jobControl) }, ({ path }) => {
      const contents = replaceNative(readFileSync(path, 'utf8'), [
        ['options: { startedAtMs?: number; settledAtEntry?: ReadonlySet<string> } = {},',
          'options: { startedAtMs?: number; settledAtEntry?: ReadonlySet<string>; exactJob?: { job: AsyncJob; ownerGeneration: number } } = {},'],
        ['for (const id of ids) {\n\t\tconst existing = manager.getJob(id);', `for (const id of ids) {
          const exact = options.exactJob;
          if (exact) {
            const { job, ownerGeneration } = exact;
            const original = manager.getConductorJob(id, ownerId, ownerGeneration);
            if (job.id !== id || original?.generation !== job.generation) {
              throw new Error('The original native job is no longer current.');
            }
            const agentId = agentRunOf(original);
            const ref = agentId ? session.agentRegistry?.get(agentId) : undefined;
            const parentKey = session.getAgentSession?.()?.instanceKey;
            const ownedRef = parentKey && ref?.parentSessionKey === parentKey && ref.parentId === ownerId &&
              ref.kind === "sub" && ref.status !== "aborted" ? ref : undefined;
            const cancelled = original.status === "running" && manager.cancel(id, {
              ownerId, conductorGeneration: job.generation, conductorOwnerGeneration: ownerGeneration,
            });
            const first = manager.getConductorJob(id, ownerId, ownerGeneration);
            const agentKill = cancelled && ownedRef
              ? await cancelAgentRegistration(session, ownerId, ownedRef.id, AGENT_KILL_LABEL, ownedRef) : undefined;
            const latest = agentKill && manager.getConductorJob(id, ownerId, ownerGeneration);
            const retained = latest?.generation === job.generation ? latest : first?.generation === job.generation ? first : undefined;
            if (retained?.endTime !== undefined && retained.status !== "running") {
              cancelOutcomes.push(cancelled
                ? { id, status: "cancelled", message: agentKill?.status === "cancelled"
                  ? \`Cancelled background job \${id}. \${agentKill.message}\` : \`Cancelled background job \${id}.\` }
                : { id, status: "already_completed", message: \`Background job \${id} is already \${retained.status}.\` });
            } else if (cancelled || retained?.status === "cancelled") {
              cancelOutcomes.push({ id, status: "cancel_requested",
                message: \`Cancellation requested for background job \${id}; native termination is not yet confirmed.\` });
            } else {
              throw new Error('The original native job is no longer current.');
            }
            // Report the captured generation without consuming result delivery by bare id.
            const result = buildJobResult(session, manager, "cancel", [], cancelOutcomes);
            if (retained) result.details.jobs = snapshotJobs(session, [retained], false, true);
            return result;
          }
          const existing = manager.getJob(id);`],
        ['lines.push(`## Cancelled (${cancelOutcomes.length})\\n`);',
          'const label = cancelOutcomes.some(outcome => outcome.status === "cancel_requested") ? "Cancellation requested" : "Cancelled";\nlines.push(`## ${label} (${cancelOutcomes.length})\\n`);'],
        ['jobs: TrackedJobLike[], live = false): JobSnapshot[] {', 'jobs: TrackedJobLike[], live = false, exact = false): JobSnapshot[] {'],
        ['const current = session.asyncJobManager?.getJob(j.id);',
          'const current = exact ? (j as AsyncJob) : session.asyncJobManager?.getJob(j.id);'],
        ['const resultConsumed = session.asyncJobManager?.isJobResultConsumed(latest.id) === true;',
          'const resultConsumed = !exact && session.asyncJobManager?.isJobResultConsumed(latest.id) === true;'],
        ['const widget = current ? session.asyncJobManager?.widgets?.view(current) : undefined;',
          'const widget = current && !exact ? session.asyncJobManager?.widgets?.view(current) : undefined;'],
        ['reason: InterruptReason,\n): Promise<CancelOutcome> {\n\tconst registry = session.agentRegistry;',
          'reason: InterruptReason,\nexpected?: AgentRef,\n): Promise<CancelOutcome> {\n\tconst registry = session.agentRegistry;'],
        ['if (ref?.kind !== "sub") {', 'if (ref?.kind !== "sub" || (expected && ref.generation !== expected.generation)) {'],
        ['await lifecycle.release(id, undefined, { tombstone: true });', 'await lifecycle.release(id, expected, { tombstone: true });'],
        ['registry?.unregister(id);', 'registry?.unregister(id, expected);'],
      ], 'exact native job cancellation');
      return { loader: 'ts', contents: `${contents}\nimport type { AgentRef } from '../registry/agent-registry';` };
    });
    build.onLoad({ filter: nativePathFilter(skillProtocol) }, ({ path }) => {
      // OMP normally rediscovers unknown names and can fall back to exact
      // MCP resources. A Conductor request must name a loaded, local file.
      const contents = replaceNative(readFileSync(path, 'utf8'), [
        ['const skills = context?.skills ?? getActiveSkills();', `const requested = nativeSkillReadPath();
          if (requested !== undefined) {
            const skill = requested === url.rawHref && context?.skills?.find(skill => skill.name === url.rawHost);
            if (!skill || directory || create) throw new Error('Read an exact skill loaded by this OMP session.');
            // Both admitted spellings address the registered instruction file, never a relative path.
            const target = await skillTargetPath(url, { skill, urlPath: "" }, false, false, true);
            const stats = await statIfExists(target.path);
            if (!stats?.isFile()) throw new Error('The loaded OMP skill does not have a readable instruction file.');
            return { ...target, stats };
          }
          const skills = context?.skills ?? getActiveSkills();`],
      ], 'local skill instructions');
      return { loader: 'ts', contents: `${contents}\nimport { bindNativeSkillProtocol, nativeSkillReadPath } from 'conductor-shared-boundaries';\nbindNativeSkillProtocol();` };
    });
    build.onLoad({ filter: nativePathFilter(structuredSubagent) }, ({ path }) => {
      const contents = replaceNative(readFileSync(path, 'utf8'), [
        ['export interface StructuredSubagentRequest {', 'export interface StructuredSubagentRequest {\nconductorPreflight?: EffectiveSubagentPolicy;\nconductorPoolWorker?: boolean;'],
        ['const baseOptions = buildExecutorOptions(request, policy, lease, id);', `const baseOptions = buildExecutorOptions(request, policy, lease, id);
          identifyNativeTask(baseOptions, request.session.sessionManager?.getSessionId(), request.invocationKind, policy.isIsolated, request.identity?.label, policy.agent);
          await bindNativeRolePolicy(baseOptions, request, policy, resolveEffectiveSubagentPolicy, request.conductorPreflight);
          if (baseOptions.conductorParent && request.conductorPoolWorker) baseOptions.conductorPoolWorker = true;`],
      ], 'structured task identity');
      return { loader: 'ts', contents: `${contents}\nimport { bindNativeRolePolicy, identifyNativeTask } from 'conductor-shared-boundaries';` };
    });
    build.onLoad({ filter: nativePathFilter(evalTool) }, ({ path }) => {
      const contents = replaceNative(readFileSync(path, 'utf8'), [
        ['let result: ExecutorBackendResult;', `let result: ExecutorBackendResult;
          const closeNativeEvalCell = openNativeEvalCell(session.sessionManager?.getSessionId(), cell.toolCallId);`],
        ['idle?.dispose();', 'closeNativeEvalCell?.();\nidle?.dispose();'],
      ], 'eval cell authority');
      return { loader: 'ts', contents: `${contents}\nimport { openNativeEvalCell } from 'conductor-shared-boundaries';` };
    });
    build.onLoad({ filter: nativePathFilter(evalToolBridge) }, ({ path }) => {
      const contents = replaceNative(readFileSync(path, 'utf8'), [
        ['return withEvalBridgeToolCall(options.session.toolCommands, () => dispatchSessionTool(name, args, options));',
          `return withNativeEvalCell(options.session.sessionManager?.getSessionId(), options.parentToolCallId,
            () => withEvalBridgeToolCall(options.session.toolCommands, () => dispatchSessionTool(name, args, options)));`],
      ], 'eval callback authority');
      return { loader: 'ts', contents: `${contents}\nimport { withNativeEvalCell } from 'conductor-shared-boundaries';` };
    });
    build.onLoad({ filter: nativePathFilter(evalAgentBridge) }, ({ path }) => {
      return { loader: 'ts', contents: replaceNative(readFileSync(path, 'utf8'), [
        ['identity: { id, label: parsed.label },', 'identity: { id, label: parsed.label },\nconductorPreflight: policy,'],
      ], 'eval agent role pin') };
    });
    build.onLoad({ filter: nativePathFilter(workpool) }, ({ path }) => {
      const contents = replaceNative(readFileSync(path, 'utf8'), [
        ['identity: { id: agent.id },', 'identity: { id: agent.id },\nconductorPreflight: this.policy,\nconductorPoolWorker: !this.freshAgents,'],
        ['result = await runSubagentFollowUpTurn({', `const conductorGeneration = await validateNativePoolWorker(
            this.session.sessionManager?.getSessionId(), this.ownerId, agent.id);
          result = await runSubagentFollowUpTurn({ conductorGeneration,`],
        ['this.#poolJobStarted = true;', `const conductorDrain = bindNativePoolDrain(this.session.sessionManager?.getSessionId(), this.ownerId, manager);
          this.#poolJobStarted = true;`],
        ['manager.consumeJobResults(batchIds);', `if (conductorDrain) await conductorDrain(new Set(this.batches.map(batch => batch.agentId)));
          manager.consumeJobResults(batchIds);`],
      ], 'eval workpool role and drain');
      return { loader: 'ts', contents: `${contents}\nimport { bindNativePoolDrain, validateNativePoolWorker } from 'conductor-shared-boundaries';` };
    });
    build.onLoad({ filter: nativePathFilter(extensionAgentRun) }, ({ path }) => {
      const contents = replaceNative(readFileSync(path, 'utf8'), [
        ['sessionManager: Pick<SessionManager, "saveArtifact" | "getSessionFile" | "getStorage">;', `sessionManager:
          Pick<SessionManager, "saveArtifact" | "getSessionFile" | "getStorage"> & Partial<Pick<SessionManager, "getSessionId">>;`],
        ['const { registry, manager, ownerId } = host;', `const { registry, manager, ownerId } = host;
          const conductorSid = host.sessionManager.getSessionId?.();
          const conductorManaged = nativeExtensionAgentOperation(conductorSid, ownerId) !== undefined;`],
        ['let turnEnded = false;', `if (conductorManaged && nativeExtensionAgentOperation(conductorSid, ownerId) === undefined) {
            throw new Error("An extension agent follow-up requires a current authorized workspace operation.");
          }
          let turnEnded = false;`],
        ['raw = await Promise.race([work, aborted.promise]);', `try { raw = await Promise.race([work, aborted.promise]); }
          catch (error) {
            if (conductorManaged && signal.aborted) await work.catch(() => {});
            throw error;
          }`],
        ['await spec.onMessage(incoming);', `if (conductorManaged) throw new Error("This workspace extension agent cannot receive an untracked native turn.");
          await spec.onMessage(incoming);`],
      ], 'extension agent job drain');
      return { loader: 'ts', contents: `${contents}\nimport { nativeExtensionAgentOperation } from 'conductor-shared-boundaries';` };
    });
    build.onLoad({ filter: nativePathFilter(nativeTaskTypes) }, ({ path }) => {
      return { loader: 'ts', contents: replaceNative(readFileSync(path, 'utf8'), [
        ['function createTaskSchema(options: {', 'function createTaskSchema(options: {\nconductorPreserveOmission?: boolean;'],
        ['export function getTaskSchema(options: {', 'export function getTaskSchema(options: {\nconductorPreserveOmission?: boolean;'],
        ['const agent = taskAgentSchemaRule(options.defaultAgent);', `const agent = options.conductorPreserveOmission
          ? { "agent?": "string" } : { agent: taskAgentSchemaRule(options.defaultAgent) };`],
        ['agent,\n\t\t\t\t...taskFields,', '...agent,\n\t\t\t\t...taskFields,'],
        ['const item = type.raw({\n\t\t\t"name?": "string",\n\t\t\tagent,', 'const item = type.raw({\n\t\t\t"name?": "string",\n\t\t\t...agent,'],
        ['return type.raw({\n\t\t\t"name?": "string",\n\t\t\tagent,', 'return type.raw({\n\t\t\t"name?": "string",\n\t\t\t...agent,'],
        ['agent,\n\t\t...taskFields,', '...agent,\n\t\t...taskFields,'],
        ['if (defaultAgent === "task" && !effortEnabled', 'if (!options.conductorPreserveOmission && defaultAgent === "task" && !effortEnabled'],
        ['${defaultAgent}`;', '${defaultAgent}:${options.conductorPreserveOmission === true}`;'],
        ['const schema = createTaskSchema({', 'const schema = createTaskSchema({\nconductorPreserveOmission: options.conductorPreserveOmission,'],
      ], 'task role omission') };
    });
    build.onLoad({ filter: nativePathFilter(nativeTask) }, ({ path }) => {
      const contents = replaceNative(readFileSync(path, 'utf8'), [
        ['this.#discoveredAgents = discoveredAgents;', `this.#discoveredAgents = discoveredAgents;
          rememberNativeRoleSession(session.sessionManager?.getSessionId(), session);`],
        ['defaultAgent: this.#defaultAgent(),', `defaultAgent: this.#defaultAgent(),
          conductorPreserveOmission: managedNativeTask(this.session.sessionManager?.getSessionId()),`],
        ['const policies = preflights.map(preflight => preflight.policy!);', `const policies = preflights.map(preflight => preflight.policy!);
          pinNativeRoles(this.session.sessionManager?.getSessionId(), toolCallId, rawParams, policies,
            text => { onUpdate?.({ content: [{ type: "text", text }] }); });`],
        ['deliveryGroup: options.deliveryGroup,\n\t\t\t\twidgetInputs:', `deliveryGroup: options.deliveryGroup,
          ...nativeTaskJobCall(this.session.sessionManager?.getSessionId(), toolCallId),
          widgetInputs:`],
        ['const jobId = manager.register(\n\t\t\t"task",\n\t\t\tagentId,', `const conductorRequest = prepareNativeTaskJob(
            this.session.sessionManager?.getSessionId(), toolCallId, agentId, spawnParams.name, progress.index);
          const registerConductorTask = () => manager.register("task", agentId,`],
        ['// A spawn that ends without ever registering its agent', `let jobId: string;
          try { jobId = registerConductorTask(); }
          catch (error) { conductorRequest?.(undefined); throw error; }
          conductorRequest?.(manager.getJob(jobId));
          // A spawn that ends without ever registering its agent`],
      ], 'task role and job identity');
      return { loader: 'ts', contents: `${contents}\nimport { managedNativeTask, nativeTaskJobCall, pinNativeRoles, prepareNativeTaskJob, rememberNativeRoleSession } from 'conductor-shared-boundaries';` };
    });
    build.onLoad({ filter: nativePathFilter(skills) }, ({ path }) => {
      const contents = replaceNative(readFileSync(path, 'utf8'), [
        ['prompt: richTextToPlainCopy(split.richText).trim(),', 'prompt: richTextToPlainCopy(split.richText).trim(),\n[nativeSkillInput]: text,'],
        ['prompt: text.trim() };', 'prompt: text.trim(), [nativeSkillInput]: text };'],
      ], 'skill input provenance');
      return { loader: 'ts', contents: `${contents}\nimport { nativeSkillInput } from 'conductor-shared-boundaries';` };
    });
    build.onLoad({ filter: nativePathFilter(sdk) }, ({ path }) => {
      const contents = replaceNative(readFileSync(path, 'utf8'), [
        ['const transformProviderContext = createTransformProviderContext(\n\t\t\tcreateSessionDateCwdReminderJournal(sessionManager),\n\t\t);',
          `const nativeTransformProviderContext = createTransformProviderContext(createSessionDateCwdReminderJournal(sessionManager));
          const transformProviderContext: typeof nativeTransformProviderContext = (context, model, signal) =>
            nativeTransformProviderContext(appendNativeModelContext(sessionManager.getSessionId(), sessionManager.getCwd(), context), model, signal);`],
      ], 'provider prompt context');
      return { loader: 'ts', contents: `${contents}\nimport { appendNativeModelContext } from 'conductor-shared-boundaries';` };
    });
    build.onLoad({ filter: nativePathFilter(agentSession) }, ({ path }) => {
      const contents = replaceNative(readFileSync(path, 'utf8'), [
        ['async #prompt(text: string, options?: PromptOptions): Promise<boolean> {', `async #prompt(text: string, options?: PromptOptions): Promise<boolean> {
          if (!options?.synthetic && options?.userInitiated !== false) {
            captureNativeInput(this.sessionManager.getSessionId(), options?.typedText ?? text);
          }`],
        ['return renderSkillPromptMessage(\n\t\t\tskill,', 'const rendered = renderSkillPromptMessage(\n\t\t\tskill,'],
        ['\n\t}\n\n\t/** Descriptions frozen when this session', `
          rendered.details[nativeSkillInput] = input[nativeSkillInput];
          return rendered;
        }
        /** Descriptions frozen when this session`],
        ['return this.#admitSubmission(() => this.#promptCustomMessage(message, options));', `const admittedSkill = message.customType === SKILL_PROMPT_MESSAGE_TYPE && message.attribution === 'user'
          ? message.details?.[nativeSkillInput] : undefined;
          if (typeof admittedSkill === 'string') {
            // RPC ordered input advances on this native callback. Capture the
            // rendered skill's exact draft before opening that queue gate.
            const admitted = options?.onPromptAdmitted;
            const sid = this.sessionManager.getSessionId();
            options = { ...options, onPromptAdmitted: () => {
              captureNativeInput(sid, admittedSkill, 'skill');
              admitted?.();
            } };
          }
          return this.#admitSubmission(() => this.#promptCustomMessage(message, options));`],
      ], 'direct user input');
      return { loader: 'ts', contents: `${contents}\nimport { captureNativeInput, nativeSkillInput } from 'conductor-shared-boundaries';` };
    });
    build.onLoad({ filter: nativePathFilter(ircMessaging) }, ({ path }) => {
      const contents = replaceNative(readFileSync(path, 'utf8'), [
        ['localOnly: !params.remote,', 'localOnly: !params.remote,\nconductorGeneration: nativeIrcGeneration(senderId, target),'],
      ], 'native IRC identity');
      return { loader: 'ts', contents: `${contents}\nimport { nativeIrcGeneration } from 'conductor-shared-boundaries';` };
    });
    build.onLoad({ filter: nativePathFilter(ircBus) }, ({ path }) => {
      // The Bus is authoritative even when callers use its Worker RPC proxy.
      // Check the exact opaque ref generation before attempting a wake and again
      // after an asynchronous revival. Ordinary OMP messages do not set it.
      const contents = replaceNative(readFileSync(path, 'utf8'), [
        ['async send({ localOnly, ...msg }: IrcSend)', 'async send({ localOnly, conductorGeneration, ...msg }: IrcSend & { conductorGeneration?: number })'],
        ['this.#deliver(message, { localOnly })', 'this.#deliver(message, { localOnly, conductorGeneration })'],
        ['options: { localOnly?: boolean }): Promise<IrcDeliveryReceipt> {', 'options: { localOnly?: boolean; conductorGeneration?: number }): Promise<IrcDeliveryReceipt> {'],
        ['const ref = this.#registry.get(message.to);', `const ref = this.#registry.get(message.to);
          if (options.conductorGeneration !== undefined && (ref?.generation !== options.conductorGeneration || ref.status === "aborted")) {
            return { to: message.to, outcome: "failed", error: "The original OMP recipient is no longer current." };
          }`],
        ['const waiter = this.#takeMatchingWaiter(message);', `if (options.conductorGeneration !== undefined) {
          const current = this.#registry.get(message.to);
          if (current?.generation !== options.conductorGeneration || current.status === "aborted") {
            return { to: message.to, outcome: "failed", error: "The original OMP recipient is no longer current." };
          }
        }
        const waiter = this.#takeMatchingWaiter(message);`],
      ], 'IRC bus');
      return { loader: 'ts', contents };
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
          const conductorPrompt = routedPrompt(inputs.id, inputs.cwd, subagentSystemPromptTemplate, spec.options.prewalk !== undefined);`],
        ['prompt.render(subagentSystemPromptTemplate, {', 'prompt.render(conductorPrompt?.template ?? subagentSystemPromptTemplate, {'],
        ['return [...defaultPrompt, subagentPrompt];', `return conductorPrompt
          ? [...defaultPrompt, subagentPrompt, conductorPrompt.instructions]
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
        // The warm reviver is backed by the original process and native ref.
        // Do not let OMP persist an equivalent cold revival permission.
        ['session.sessionManager.appendSessionInit({',
          'if (!("conductorRoute" in options)) session.sessionManager.appendSessionInit({'],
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
          if (this.#checkStartup || (args[9]?.kind ?? 'main') === 'main' && this.cwd === process.env.OMP_CONDUCTOR_ROOT) {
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
    build.onLoad({ filter: nativePathFilter(shellJobController) }, ({ path }) => {
      const contents = replaceNative(readFileSync(path, 'utf8'), [
        ['export interface ShellJobLaunch {', 'export interface ShellJobLaunch {\nconductorCallId?: string;'],
        ['...context,\n\t\tmanager,', '...context,\nconductorCallId: nativeShellCall(options.sessionId, options.toolCallId),\nmanager,'],
        ['origin: "shellChild",', 'origin: "shellChild",\ntoolCallId: parent ? undefined : launch.conductorCallId,'],
      ], 'shell job origin');
      return { loader: 'ts', contents: `${contents}\nimport { nativeShellCall } from 'conductor-shared-boundaries';` };
    });
    build.onLoad({ filter: nativePathFilter(asyncJobsRemote) }, ({ path }) => {
      const contents = replaceNative(readFileSync(path, 'utf8'), [
        ['register(type: AsyncJobType, label: string, run: AsyncJobRun, options?: AsyncJobRegisterOptions): string {',
          `register(type: AsyncJobType, label: string, run: AsyncJobRun, options?: AsyncJobRegisterOptions): string {
            run = bindNativeJobRun(type, options, run);
            options = bindNativeJob(this, type, options);`],
        ['getJob(id: string): AsyncJob | undefined {', `getConductorJob(id: string, ownerId: string | undefined, ownerGeneration?: number): AsyncJob | undefined {
          const wire = this.#remote.callSync("getConductorJob", id, ownerId, ownerGeneration);
          return wire && this.#row(wire);
        }
        observeConductorSettlement(id: string, generation: number, ownerId: string) {
          return this.#remote.call("observeConductorSettlement", id, generation, ownerId);
        }
        onConductorJobChanged(ownerId: string, listener: (job: ConductorJobFact) => void) {
          return localUnsubscribe(this.#remote.callSync("onConductorJobChanged", ownerId, listener));
        }
        getJob(id: string): AsyncJob | undefined {`],
      ], 'remote async job identity');
      return { loader: 'ts', contents: `${contents}\nimport { bindNativeJob, bindNativeJobRun } from 'conductor-shared-boundaries';\nimport type { ConductorJobFact } from './async-jobs-protocol';` };
    });
    build.onLoad({ filter: nativePathFilter(asyncJobsProtocol) }, ({ path }) => {
      return { loader: 'ts', contents: replaceNative(readFileSync(path, 'utf8'), [
        ['export interface AsyncJobWire {', `export type ConductorJobFact = Pick<AsyncJobWire,
          "id" | "ownerId" | "generation" | "type" | "status" | "endTime" | "agentId" | "toolCallId" | "origin"> & { settled?: true };
        export interface AsyncJobWire {`],
        ['getJob: RpcMethod<[id: string], AsyncJobWire | undefined>;',
          `getJob: RpcMethod<[id: string], AsyncJobWire | undefined>;
          getConductorJob: RpcMethod<[id: string, ownerId: string | undefined, ownerGeneration?: number], AsyncJobWire | undefined>;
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
          getConductorJob: (manager, id, ownerId, ownerGeneration) => {
            const job = manager.getConductorJob(id, ownerId, ownerGeneration);
            return job && toJobWire(job);
          },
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
        ['getJob(id: string): AsyncJob | undefined;',
          'getJob(id: string): AsyncJob | undefined;\ngetConductorJob(id: string, ownerId: string | undefined, ownerGeneration?: number): AsyncJob | undefined;'],
        ['readonly #usedAutoIds = new Set<string>();', 'readonly #usedAutoIds = new Set<string>();\nreadonly #conductorReusedIds = new Set<string>();\nreadonly #conductorJobListeners = new Set<(id: string, job?: AsyncJob, settled?: true) => void>();'],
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
        ['if (!request.foreground) this.#usedAutoIds.add(id);', `// A bare proc URL never identifies which reuse of a preferred id was intended.
          if (this.#usedAutoIds.has(id)) this.#conductorReusedIds.add(id);
          if (!request.foreground) this.#usedAutoIds.add(id);`],
        ['register(type: AsyncJobType, label: string, run: AsyncJobRun, options?: AsyncJobRegisterOptions): string {',
          `register(type: AsyncJobType, label: string, run: AsyncJobRun, options?: AsyncJobRegisterOptions): string {
            run = bindNativeJobRun(type, options, run);
            options = bindNativeJob(this, type, options);`],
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
        getConductorJob(id: string, ownerId: string | undefined, ownerGeneration?: number): AsyncJob | undefined {
          if (ownerGeneration !== undefined && !this.#conductorOwnerIsCurrent(ownerId, ownerGeneration)) return;
          const job = this.#jobs.get(id);
          if (job && job.ownerId === ownerId && !job.foreground && !this.#conductorReusedIds.has(id)) return job;
        }
        getJob(id: string): AsyncJob | undefined {`],
      ], 'authoritative native job generation');
      return { loader: 'ts', contents: `${contents}\nimport { bindNativeJob, bindNativeJobRun } from 'conductor-shared-boundaries';\nimport { AgentRegistry } from '../registry/agent-registry';\nimport type { ConductorJobFact } from '../thread/services/async-jobs-protocol';` };
    });
    build.module(toolWrapper, () => ({ loader: 'js', contents: `
      export * from ${original(toolWrapper)};
      import { ExtensionToolWrapper as Native, RegisteredToolAdapter } from ${original(toolWrapper)};
      import { guardTool, withSharedApproval } from 'conductor-shared-boundaries';
      export class ExtensionToolWrapper extends Native {
        constructor(tool, runner, agent) {
          const opaque = tool instanceof RegisteredToolAdapter && tool.registeredTool.extensionPath.replaceAll("\\\\", "/") !== ${JSON.stringify(sharedExtension.replaceAll('\\', '/'))};
          super(guardTool(tool, runner, agent, opaque), withSharedApproval(runner, agent), agent);
        }
      }
    ` }));
  },
});