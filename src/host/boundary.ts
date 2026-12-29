import type { ExtensionAsyncJobAccess } from '@oh-my-pi/pi-coding-agent/extensibility/extensions/types';
import type { ExtensionRunner } from '@oh-my-pi/pi-coding-agent/extensibility/extensions/runner';

// The pinned native job manager implements these fields in the preload, on both RPC ends.
declare module '@oh-my-pi/pi-coding-agent/async/job-manager' {
  interface AsyncJobFilter {
    conductorGeneration?: number;
    conductorOwnerGeneration?: number;
  }
}

// The preload and trusted extension can have separate module instances in one VM.
// Only transfer the host job manager; ordinary native tools do not pass through Conductor.
const key = Symbol.for('omp-conductor.shared.native-jobs');
const host = globalThis as typeof globalThis & { [key]?: Map<string, NonNullable<ExtensionAsyncJobAccess['manager']>> };
const sources = host[key] ??= new Map();

export function registerNativeJobs(runner: Pick<ExtensionRunner, 'sessionId'>, source: ExtensionAsyncJobAccess['manager']) {
  if (source) sources.set(runner.sessionId, source);
}

export function takeNativeJobs(sid: string) {
  const source = sources.get(sid);
  sources.delete(sid);
  return source;
}
