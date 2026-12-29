import { Worker, parentPort, workerData, type WorkerOptions } from 'node:worker_threads';
import type { RealScanStats } from '../publication/real-files.ts';

export type BackgroundProgress = { stage: string; files: number; bytes: number; batches: number; errors: number };
export type RealScanProgress = BackgroundProgress & { watermark: number; updatedAt: number; scanStats?: RealScanStats };
export type BackgroundControl = { signal: AbortSignal; progress: (progress: BackgroundProgress) => void };
type Request<T> = { request: T; cancelled: SharedArrayBuffer };
type Reply<T> = { kind: 'progress'; progress: BackgroundProgress } | { kind: 'result'; result: T } |
  { kind: 'error'; name: string; message: string; code?: string; details?: unknown; evidence?: unknown; stack?: string };

export async function runBackground<T>(entry: URL, request: unknown,
  { signal, onProgress, unref, transferList }: { signal?: AbortSignal; onProgress?: (progress: BackgroundProgress) => void;
    unref?: boolean; transferList?: WorkerOptions['transferList'] }): Promise<T> {
  signal?.throwIfAborted();
  const cancelled = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
  const flag = new Int32Array(cancelled);
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  const worker = new Worker(entry, { workerData: { request, cancelled } satisfies Request<unknown>, transferList });
  let finished = false;
  let progressError: { reason: unknown } | undefined;
  const abort = () => {
    Atomics.store(flag, 0, 1);
    worker.postMessage('cancel');
  };
  const finish = (reply?: Reply<T> & { kind: 'result' }, error?: unknown) => {
    if (finished) return;
    finished = true;
    signal?.removeEventListener('abort', abort);
    // The handler has completed its cleanup before sending its result or error.
    void worker.terminate().catch(() => {});
    if (signal?.aborted) reject(signal.reason);
    else if (progressError) reject(progressError.reason);
    else if (reply) resolve(reply.result);
    else reject(error);
  };
  worker.on('message', (reply: Reply<T>) => {
    if (reply.kind === 'progress') {
      if (!finished && !Atomics.load(flag, 0)) {
        try { onProgress?.(reply.progress); }
        catch (reason) { progressError = { reason }; abort(); }
      }
    } else if (reply.kind === 'result') finish(reply);
    else {
      const { name, message, code, details, evidence, stack } = reply;
      finish(undefined, Object.assign(new Error(message), { name, code, details, evidence, ...(stack !== undefined && { stack }) }));
    }
  });
  worker.on('error', error => finish(undefined, error));
  worker.on('exit', code => finish(undefined, new Error(`Background worker exited before completing (code ${code}).`)));
  if (unref) worker.unref();
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  return promise;
}

export function serveBackground<T, R>(handler: (request: T, control: BackgroundControl) => R | Promise<R>): void {
  const port = parentPort;
  if (!port) throw new Error('Background handler requires a worker.');
  const { request, cancelled } = workerData as Request<T>;
  const flag = new Int32Array(cancelled);
  const controller = new AbortController();
  const { signal } = controller;
  const reason = new DOMException('Background operation cancelled.', 'AbortError');
  const aborted = () => Atomics.load(flag, 0) !== 0;
  // The atomic flag is visible even during a synchronous read or SQLite stage.
  // The message delivers the AbortSignal event to any asynchronous listeners.
  Object.defineProperties(signal, {
    aborted: { get: aborted },
    reason: { get: () => aborted() ? reason : undefined },
    throwIfAborted: { value: () => { if (aborted()) throw reason; } },
  });
  port.on('message', () => controller.abort(reason));
  const progress = (update: BackgroundProgress) => {
    signal.throwIfAborted();
    port.postMessage({ kind: 'progress', progress: update } satisfies Reply<R>);
  };
  void (async () => {
    try {
      signal.throwIfAborted();
      const result = await handler(request, { signal, progress });
      port.postMessage({ kind: 'result', result } satisfies Reply<R>);
    } catch (error) {
      const { name = 'Error', message = String(error), stack, code, details, evidence } = (error ?? {}) as Partial<Error> &
        { code?: string; details?: unknown; evidence?: unknown };
      port.postMessage({ kind: 'error', name, message, stack, code, details, evidence } satisfies Reply<R>);
    }
  })();
}
