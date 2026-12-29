// Only --preload this in the disposable host started by view-host.live.ts.
import { plugin } from 'bun';
import { AsyncLocalStorage } from 'node:async_hooks';
import { appendFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import type * as Executor from '@oh-my-pi/pi-coding-agent/task/executor';

const root = process.env.VIEW_PROBE_DIR!;
const logical = process.env.VIEW_PROBE_MODE === 'logical';
const agent = new AsyncLocalStorage<string>();
const project = join(root, 'project');
const target = import.meta.resolveSync('@oh-my-pi/pi-coding-agent/task/executor');
const log = (data: object) => appendFileSync(join(root, 'routing.jsonl'), JSON.stringify(data) + '\n');

// A Bun plugin is VM-local. Test propagation only for native task workers,
// never unrelated workers (language servers, browsers, etc.).
if (Bun.isMainThread && process.env.VIEW_PROBE_WORKERS === '1') {
  globalThis.Worker = new Proxy(globalThis.Worker, {
    construct(WorkerClass, args, newTarget) {
      const [entry, options] = args;
      if (options?.argv?.includes('__omp_worker_subagent') || String(entry).endsWith('/subagent-worker-entry.ts')) {
        const preload = options?.preload ?? [];
        args[1] = { ...options, preload: [...(Array.isArray(preload) ? preload : [preload]), import.meta.path] };
      }
      return Reflect.construct(WorkerClass, args, newTarget);
    },
  });
}

// Negative control: redirect only the fixture's ordinary JS file operations.
// Native add-ons, fd operations and external programs receive no redirection.
if (logical) {
  function redirect<T extends object>(obj: T, key: keyof T) {
    const fn = obj[key];
    if (typeof fn !== 'function') throw Error(String(key));
    Reflect.set(obj, key, new Proxy(fn, {
      apply(original, self, args) {
        const id = agent.getStore();
        const file = args[0];
        if (id && typeof file === 'string' && dirname(resolve(file)) === project &&
            ['shared.txt', 'private.txt', 'value.ts'].includes(basename(file))) {
          log({ id, fn: key, file: basename(file) });
          args[0] = join(root, id, basename(file));
        }
        return Reflect.apply(original, self, args);
      },
    }));
  }
  redirect(Bun, 'file');
  for (const key of ['readFile', 'writeFile', 'open', 'stat', 'lstat'] as const) redirect(fs, key);
}

plugin({
  name: 'view-probe',
  setup(build) {
    function dispatch(run: typeof Executor.runSubprocess, options: Executor.ExecutorOptions) {
      const id = options.id.split('.').at(-1)!;
      const parent = resolve(options.cwd);
      const nested = dirname(parent) === root && /^Probe[A-Z]$/.test(basename(parent));
      if (!/^(Alpha|Beta|Probe[A-Z])$/.test(id) || options.worktree || (parent !== project && !nested)) {
        throw Error(`Unexpected probe dispatch: ${options.id} at ${options.cwd}`);
      }
      const cwd = logical ? project : join(root, id);
      log({ id, cwd, original: options.cwd });
      return agent.run(id, () => run({ ...options, cwd }));
    }
    // Keep the executor <-> SDK import cycle synchronous. A top-level await
    // on the original executor here deadlocks SDK startup.
    const source = JSON.stringify(`${target}?view-probe-original`);
    build.module('view-probe-dispatch', () => ({ loader: 'object', exports: { dispatch } }));
    build.module(target, () => ({ loader: 'js', contents: `
      export * from ${source};
      import { runSubprocess as run } from ${source};
      import { dispatch } from 'view-probe-dispatch';
      export function runSubprocess(options) { return dispatch(run, options); }
    ` }));
  },
});
