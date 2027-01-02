import { dlopen, ptr, type Library } from 'bun:ffi';
import { PassThrough, Writable } from 'node:stream';
import { Worker } from 'node:worker_threads';
import { WorkspaceError } from '../../bin/workspace-component.mjs';
import { processIdentity } from '../storage/process-identity.ts';

const api = {
  CreatePipe: { args: ['ptr', 'ptr', 'ptr', 'u32'], returns: 'i32' },
  CloseHandle: { args: ['u64'], returns: 'i32' },
  GetLastError: { args: [], returns: 'u32' },
} as const;
let kernel: Library<typeof api> | undefined;

type LaunchMessage = { pid: number } | { code: number } | { error: number } | ArrayBuffer;

export async function launchWindowsWorkspace(executable: string, timeout: number, signal?: AbortSignal) {
  const win = (kernel ??= dlopen('kernel32.dll', api)).symbols;
  const handles = new BigUint64Array(4);
  const close = (index: number) => {
    if (handles[index]) win.CloseHandle(handles[index]);
    handles[index] = 0n;
  };
  const exited = Promise.withResolvers<number | null>();
  const started = Promise.withResolvers<number>();
  const stdout = new PassThrough();
  // ShellExecuteEx does not support STARTF_USESTDHANDLES. Create the same two
  // anonymous streams as spawn, and let the approved process take its ends.
  if (!win.CreatePipe(ptr(handles), ptr(handles, 8), null, 65536) ||
    !win.CreatePipe(ptr(handles, 16), ptr(handles, 24), null, 65536)) {
    const error = win.GetLastError();
    for (const index of handles.keys()) close(index);
    throw new WorkspaceError('WORKSPACE_PIPE', `Cannot create workspace pipes (Win32 ${error}).`);
  }
  let launch: Worker;
  try {
    const args = `--workspace ${process.pid} ${processIdentity(process.pid)} ${handles[0]} ${handles[3]}`;
    launch = new Worker(new URL('./windows-launch-worker.ts', import.meta.url), {
      workerData: { executable, args, output: handles[2] },
    });
  } catch (error) {
    for (const index of handles.keys()) close(index);
    throw error;
  }
  const cancel = () => started.reject(signal!.reason);
  const timer = setTimeout(() => started.reject(new WorkspaceError('WINFSP_ELEVATION_TIMEOUT',
    'Workspace elevation timed out. Cancel the pending administrator prompt before retrying.')), timeout);
  launch.on('message', (reply: LaunchMessage) => {
    if (reply instanceof ArrayBuffer) stdout.write(Buffer.from(reply));
    else if ('pid' in reply) {
      close(0);
      close(3);
      started.resolve(reply.pid);
    } else if ('code' in reply) exited.resolve(reply.code);
    else started.reject(reply.error === 1223
      ? new WorkspaceError('WINFSP_ELEVATION_DENIED', 'Windows workspace elevation was declined.')
      : new WorkspaceError('WINFSP_ELEVATION_FAILED', `Cannot elevate the Windows workspace (Win32 ${reply.error}).`));
  });
  launch.once('error', error => started.reject(new WorkspaceError('WINFSP_ELEVATION_FAILED',
    error instanceof Error ? error.message : String(error))));
  launch.once('exit', () => {
    close(0);
    close(2);
    close(3);
    stdout.destroy();
    exited.resolve(null);
    started.reject(new WorkspaceError('WINFSP_ELEVATION_FAILED', 'Windows workspace exited before connecting.'));
  });
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    const pid = await started.promise;
    // CreatePipe streams are synchronous. A slow reader must not block the
    // host's control deadlines or an independent workspace's event delivery.
    const writer = new Worker(new URL('./windows-write-worker.ts', import.meta.url), { workerData: handles[1] });
    const stdin = new Writable({
      write(bytes: Buffer, _, done) {
        writer.once('message', (error: number) => done(error ? new Error(`Workspace write failed (Win32 ${error}).`) : null));
        writer.postMessage(bytes);
      },
      destroy(error, done) {
        writer.postMessage(null);
        done(error);
      },
    });
    writer.once('error', error => stdin.destroy(error instanceof Error ? error : new Error(String(error))));
    writer.once('exit', () => close(1));
    void exited.promise.then(() => stdin.destroy());
    return { pid, stdin, stdout, exited: exited.promise, abort() { stdin.destroy(); stdout.destroy(); } };
  } catch (error) {
    // Keep the two child handles reserved until the pending UAC call returns.
    // A late approval can see only EOF, never a recycled host handle or hello.
    close(1);
    launch.unref();
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}
