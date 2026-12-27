// Inject a receive-side gap around the actual installed native callback. Do not edit its input or result.
import { strict as assert } from 'node:assert';
import { appendFileSync, readFileSync, realpathSync } from 'node:fs';
import { threadId } from 'node:worker_threads';
import { plugin } from 'bun';
import type { SingleResult } from '@oh-my-pi/pi-coding-agent/task/task-details';
import type * as Route from '../src/host/route.ts';

const target = process.env.CONDUCTOR_ACCEPTANCE_ROUTE_MODULE;
const receipt = process.env.CONDUCTOR_ACCEPTANCE_ROUTE_RECEIPT;
const gate = process.env.CONDUCTOR_ACCEPTANCE_ROUTE_GATE;
assert(target && receipt && gate);
const routePath = realpathSync.native(target);
const marker = '.ReplayObserver';

// Follow the observer into OMP subagent Workers, not unrelated Worker entries.
globalThis.Worker = new Proxy(globalThis.Worker, {
  construct(WorkerClass, args, newTarget) {
    const [entry, options] = args;
    if (options?.argv?.includes('__omp_worker_subagent') || /[/\\]subagent-worker-entry\.ts$/.test(String(entry))) {
      const configured = options?.preload;
      const preloads = typeof configured === 'string' ? [configured] : configured ?? [];
      if (!preloads.includes(import.meta.path)) args[1] = { ...options, preload: [import.meta.path, ...preloads] };
    }
    return Reflect.construct(WorkerClass, args, newTarget);
  },
});
const key = Symbol.for('conductor.acceptance.native-callback');
type Dispatch = typeof Route.routeSubprocess;
type Pending = Parameters<Dispatch>;
type WorkerRequest = Parameters<typeof Route.routeWorker>[1];
const pending = new Map<string, { dispatch: Dispatch; args: Pending }>();
const observedParents = new WeakSet<Map<string, unknown>>();
const runtime = globalThis as typeof globalThis & { [key]?: { dispatch: (callback: Dispatch, ...args: Pending) => Promise<SingleResult>;
  observeWorker: (request: WorkerRequest) => void; observeRetirement: (parents: Map<string, unknown>) => void } };
const record = (event: string, fields: Record<string, unknown>) => appendFileSync(receipt, JSON.stringify({ event, pid: process.pid, ...fields }) + '\n');

async function replay(event: string, callback: Dispatch, args: Pending) {
  try {
    await callback(...args);
    record(event, { denied: false });
    throw Error(`${event}: the native item ran twice`);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    record(event, { denied: /authenticated parent and call/.test(reason), reason });
    assert.match(reason, /authenticated parent and call/);
  }
}

runtime[key] = {
  async dispatch(callback, run, options) {
    const parent = options.conductorParent;
    if (!parent || !options.id.endsWith(marker)) return callback(run, options);
    const args: Pending = [run, options];
    assert(!pending.has(parent.sid));
    pending.set(parent.sid, { dispatch: callback, args });
    const result = await callback(...args);
    record('native-result-held-before-receiver', { member: options.id, itemIndex: options.index, callId: options.parentToolCallId });
    const barrier = new URL(gate);
    barrier.searchParams.set('pid', String(process.pid));
    const released = await fetch(barrier);
    assert(released.ok, 'The test receiver did not reconnect');
    await replay('same-native-item-replayed-after-receive-gap', callback, args);
    return result;
  },
  observeWorker({ options }) {
    if (!Bun.isMainThread && options.id.endsWith(marker)) {
      record('native-worker-item-entered', { threadId, member: options.id, itemIndex: options.index, callId: options.parentToolCallId });
    }
  },
  observeRetirement(parents) {
    if (observedParents.has(parents)) return;
    observedParents.add(parents);
    const set = parents.set;
    // The executor and the trusted extension can load separate copies of the
    // route module. Both use this same runtime authority map for retirement.
    parents.set = function (sid, parent) {
      const result = set.call(this, sid, parent);
      if (parent !== null) return result;
      const request = pending.get(sid);
      if (request) {
        pending.delete(sid);
        void replay('stale-native-item-after-parent-retired', request.dispatch, request.args).catch(error => {
          record('native-replay-observer-error', { reason: String(error) });
        });
      }
      return result;
    };
  },
};
plugin({ name: 'installed-native-callback-replay', setup(build) {
  build.onLoad({ filter: /[/\\]src[/\\]host[/\\]route\.ts$/ }, ({ path }) => {
    if (realpathSync.native(path) !== routePath) return;
    let source = readFileSync(path, 'utf8');
    // Wrap the real installed exports in the loaded module, with its original
    // route state, body and result. No installed file is rewritten.
    for (const [anchor, replacement] of [
      ['export async function routeSubprocess(', 'async function observedRouteSubprocess('],
      ['export function routeWorker(', 'function observedRouteWorker('],
    ] as const) {
      assert.equal(source.split(anchor).length, 2, `Missing unique installed callback boundary: ${anchor}`);
      source = source.replace(anchor, replacement);
    }
    return { loader: 'ts', contents: `${source}
      const observer = globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(key))})];
      observer.observeRetirement(parents);
      export function routeSubprocess(...args: Parameters<typeof observedRouteSubprocess>) {
        return observer.dispatch(observedRouteSubprocess, ...args);
      }
      export function routeWorker(...args: Parameters<typeof observedRouteWorker>) {
        observer.observeWorker(args[1]);
        return observedRouteWorker(...args);
      }
    ` };
  });
} });
