import { readFileSync } from 'node:fs';
import { startDiscovery, type DiscoveryMessage, type DiscoveryReady } from '../src/host/discovery-wire.ts';
import { watchRealInputs, type RealScanProgress } from '../src/host/real-watch.ts';
import type { WorkspaceLease, WorkspaceStore } from '../src/storage/workspace-store.ts';

export async function within<T>(pending: Promise<T>, label: string, ms = 5000): Promise<T> {
  const expired = Promise.withResolvers<never>();
  const timer = setTimeout(() => expired.reject(new Error(`Timed out: ${label}`)), ms);
  try { return await Promise.race([pending, expired.promise]); }
  finally { clearTimeout(timer); }
}

export async function pauseLinuxProvider(pid: number) {
  process.kill(pid, 'SIGSTOP');
  try {
    const deadline = AbortSignal.timeout(2000);
    while (!/^State:\s+T/m.test(readFileSync(`/proc/${pid}/status`, 'utf8'))) {
      deadline.throwIfAborted();
      await Bun.sleep(1); // The kernel's stopped state is the barrier, not the delay.
    }
  } catch (error) {
    process.kill(pid, 'SIGCONT');
    throw error;
  }
}

export function productionObservation(store: WorkspaceStore, lease: WorkspaceLease, callbacks: {
  wire?: (message: DiscoveryMessage, armedAt: number) => void;
  progress?: (progress: RealScanProgress) => void;
  notice?: (message: string) => void;
} = {}) {
  let expectPaths: ((message: string) => void) | undefined;
  const observed = Promise.withResolvers<DiscoveryReady>();
  void observed.promise.catch(() => {});
  const watcher = watchRealInputs(store, lease, {
    wake() {}, progress: callbacks.progress,
    discover(request, onLive) {
      const armedAt = performance.now();
      const native = startDiscovery(request, message => { callbacks.wire?.(message, armedAt); onLive(message); });
      const ready = native.ready.then(message => {
        callbacks.wire?.(message, armedAt);
        observed.resolve(message);
        return message;
      }, error => { observed.reject(error); throw error; });
      return { ...native, ready };
    },
    notice(message) { expectPaths?.(message); callbacks.notice?.(message); },
  });
  return { watcher, ready: observed.promise, async reports(paths: readonly string[], edit: () => void, timeout?: number) {
    const remainder = new Set(paths);
    const complete = Promise.withResolvers<void>();
    expectPaths = message => {
      const prefix = '文件有变化：';
      if (!message.startsWith(prefix)) return;
      for (const path of message.slice(prefix.length).split(', ')) remainder.delete(path);
      if (!remainder.size) complete.resolve();
    };
    try {
      edit();
      await within(complete.promise, `verified discovery notices: ${paths.join(', ')}`, timeout);
    } finally { expectPaths = undefined; }
  } };
}
