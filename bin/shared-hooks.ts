import { plugin } from 'bun';
import { withSharedApproval } from '../src/shared-approval.ts';
import { bindNativeShellParent, guardTool, registerNativeJobs } from '../src/shared-boundary.ts';
import { guardRouteStartup, routeSubprocess, routeWorker } from '../src/shared-route.ts';

// Workers have their own module loader. Install the same native gates before
// their service imports, leaving unrelated Worker entry points untouched.
if (Bun.isMainThread || process.env.OMP_CONDUCTOR_P1 === '1') {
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
}

const executor = import.meta.resolveSync('@oh-my-pi/pi-coding-agent/task/executor');
const toolWrapper = import.meta.resolveSync('@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper');
const extensionRunner = import.meta.resolveSync('@oh-my-pi/pi-coding-agent/extensibility/extensions/runner');
const jobManager = import.meta.resolveSync('@oh-my-pi/pi-coding-agent/async/job-manager');
const original = (id: string) => JSON.stringify(`${id}?conductor-shared-original`);
plugin({
  name: 'conductor-shared-native',
  setup(build) {
    // The executor and SDK form a synchronous cycle. Do not await an import
    // inside the module factory or the pinned host deadlocks during startup.
    build.module('conductor-shared-boundaries', () => ({ loader: 'object',
      exports: { bindNativeShellParent, guardRouteStartup, guardTool, registerNativeJobs, routeSubprocess, routeWorker, withSharedApproval } }));
    build.module(executor, () => ({ loader: 'js', contents: `
      export * from ${original(executor)};
      import { runSubprocess as run, runSubagentRunRequest as runWorker } from ${original(executor)};
      import { routeSubprocess, routeWorker } from 'conductor-shared-boundaries';
      export function runSubprocess(options) { return routeSubprocess(run, options); }
      export function runSubagentRunRequest(request) { return routeWorker(runWorker, request); }
    ` }));
    build.module(extensionRunner, () => ({ loader: 'js', contents: `
      export * from ${original(extensionRunner)};
      import { ExtensionRunner as Native } from ${original(extensionRunner)};
      import { guardRouteStartup, registerNativeJobs } from 'conductor-shared-boundaries';
      export class ExtensionRunner extends Native {
        #checkStartup;
        constructor(...args) {
          super(...args);
          registerNativeJobs(this.sessionId, args[8]?.manager);
          if (process.env.OMP_CONDUCTOR_P1 === '1') this.#checkStartup = guardRouteStartup(args[9]?.id);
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
    build.module(jobManager, () => ({ loader: 'js', contents: `
      export * from ${original(jobManager)};
      import { AsyncJobManager as Native } from ${original(jobManager)};
      import { bindNativeShellParent } from 'conductor-shared-boundaries';
      export class AsyncJobManager extends Native {
        register(type, label, run, options) {
          return super.register(type, label, run, bindNativeShellParent(this, type, options));
        }
      }
    ` }));
    build.module(toolWrapper, () => ({ loader: 'js', contents: `
      export * from ${original(toolWrapper)};
      import { ExtensionToolWrapper as Native } from ${original(toolWrapper)};
      import { guardTool, withSharedApproval } from 'conductor-shared-boundaries';
      export class ExtensionToolWrapper extends Native {
        constructor(tool, runner, agent) { super(guardTool(tool, runner, agent), withSharedApproval(runner, agent), agent); }
      }
    ` }));
  },
});