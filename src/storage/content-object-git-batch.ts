import { spawn, spawnSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { gitEnv } from '../baseline/baseline-git.ts';

const pageSize = 64 * 1024;
const gitIdleMs = 60_000;
const complete = -1, failed = -2, cancelled = -3, stopped = -4;

export type GitBatchCommand = { cwd: string; oids: readonly string[]; check?: boolean };
export type GitBatchVisit = (chunk: Buffer) => void;

function invocation({ cwd, oids, check }: GitBatchCommand) {
  const args = ['--no-optional-locks', '--no-replace-objects', `--git-dir=${cwd}`, 'cat-file',
    check ? '--batch-check' : '--batch'];
  const env = { ...gitEnv(), GIT_COMMON_DIR: cwd, GIT_OBJECT_DIRECTORY: `${cwd}/objects`,
    GIT_ALLOW_PROTOCOL: '', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' };
  return { args, env, input: `${oids.join('\n')}\n` };
}

export function boundedGitBatch(command: GitBatchCommand, maxBuffer: number) {
  const { args, env, input } = invocation(command);
  const child = spawnSync('git', args, { cwd: command.cwd, env, input, windowsHide: true, maxBuffer, timeout: gitIdleMs });
  if (child.error) throw child.error;
  if (child.status !== 0) throw new Error(child.stderr.toString().trim() || `Git exited (${child.status ?? child.signal})`);
  return child.stdout;
}

export async function streamGitBatch(command: GitBatchCommand, visit: GitBatchVisit, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const { args, env, input } = invocation(command);
  const child = spawn('git', args, { cwd: command.cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>();
  child.once('close', (code, killed) => exited.resolve({ code, signal: killed }));
  let stderr = '', failure: Error | undefined;
  child.on('error', error => { failure ??= error; });
  child.stdin.on('error', error => { failure ??= error; });
  child.stderr.setEncoding('utf8').on('data', (text: string) => { stderr = (stderr + text).slice(-2048); });
  const stop = () => { child.kill('SIGKILL'); };
  const watchdog = setTimeout(() => {
    failure ??= new Error('Git blob stream timed out.');
    stop();
  }, gitIdleMs);
  signal?.addEventListener('abort', stop, { once: true });
  try {
    signal?.throwIfAborted();
    child.stdin.end(input);
    for await (const bytes of child.stdout as AsyncIterable<Buffer>) {
      signal?.throwIfAborted();
      watchdog.refresh();
      visit(bytes);
    }
    const exit = await exited.promise;
    signal?.throwIfAborted();
    if (exit.code !== 0 || failure) {
      throw new Error(stderr.trim() || failure?.message || `Git exited (${exit.code ?? exit.signal})`, { cause: failure });
    }
  } finally {
    clearTimeout(watchdog);
    signal?.removeEventListener('abort', stop);
    if (child.exitCode === null && child.signalCode === null) stop();
    await exited.promise;
  }
}

// A single acknowledged page bridges a real Git stdout pipe to synchronous callers.
// The worker owns the subprocess and kills it on cancellation; no Git bytes are spooled.
export function streamGitBatchSync(command: GitBatchCommand, visit: GitBatchVisit, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const shared = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT + pageSize);
  const state = new Int32Array(shared, 0, 1);
  const bytes = Buffer.from(shared, Int32Array.BYTES_PER_ELEMENT);
  const worker = new Worker(new URL('./content-object-git-batch-worker.ts', import.meta.url), { workerData: { command, shared } });
  // Start-up failures that prevent the worker entry point from executing are
  // reported by the bounded wait below; avoid an unhandled Worker event later.
  worker.on('error', () => {});
  worker.unref();
  try {
    let deadline = performance.now() + gitIdleMs;
    for (;;) {
      signal?.throwIfAborted();
      const count = Atomics.load(state, 0);
      if (count === complete) return;
      if (count === failed) {
        const end = bytes.indexOf(0);
        throw new Error(bytes.toString('utf8', 0, end < 0 ? bytes.length : end));
      }
      if (count > 0) {
        visit(bytes.subarray(0, count));
        Atomics.store(state, 0, 0);
        Atomics.notify(state, 0);
        deadline = performance.now() + gitIdleMs;
      } else {
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw new Error('Git blob stream worker stopped responding.');
        Atomics.wait(state, 0, 0, Math.min(remaining, 50));
      }
    }
  } finally {
    const status = Atomics.exchange(state, 0, cancelled);
    if (status !== complete && status !== failed) {
      Atomics.notify(state, 0);
      worker.postMessage('cancel');
      // The caller can stop immediately after this function returns. Give the
      // worker a bounded chance to reap the Git child before returning control.
      if (Atomics.wait(state, 0, cancelled, 1000) === 'timed-out') void worker.terminate().catch(() => {});
    }
  }
}

export async function serveGitBatch(command: GitBatchCommand, shared: SharedArrayBuffer, signal: AbortSignal) {
  const state = new Int32Array(shared, 0, 1);
  const bytes = Buffer.from(shared, Int32Array.BYTES_PER_ELEMENT);
  function publish(next: number) {
    if (Atomics.compareExchange(state, 0, 0, next) === cancelled) {
      throw new DOMException('Git blob stream cancelled.', 'AbortError');
    }
    Atomics.notify(state, 0);
  }
  try {
    if (Atomics.load(state, 0) === cancelled) return;
    await streamGitBatch(command, chunk => {
      for (let offset = 0; offset < chunk.length;) {
        const count = chunk.copy(bytes, 0, offset, offset + bytes.length);
        publish(count);
        Atomics.wait(state, 0, count);
        if (Atomics.load(state, 0) === cancelled) throw new DOMException('Git blob stream cancelled.', 'AbortError');
        offset += count;
      }
    }, signal);
    publish(complete);
  } catch (error) {
    if (Atomics.load(state, 0) !== cancelled) {
      const length = bytes.write(error instanceof Error ? error.message : String(error), 0, bytes.length - 1, 'utf8');
      bytes[length] = 0;
      if (Atomics.compareExchange(state, 0, 0, failed) !== cancelled) Atomics.notify(state, 0);
    }
  } finally {
    if (Atomics.compareExchange(state, 0, cancelled, stopped) === cancelled) Atomics.notify(state, 0);
  }
}
