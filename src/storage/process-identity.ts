import { dlopen, ptr, type Library } from 'bun:ffi';
import { inspectPosixProcess, type ProcessState } from './posix-process-identity.ts';

const api = {
  OpenProcess: { args: ['u32', 'i32', 'u32'], returns: 'u64' },
  GetProcessTimes: { args: ['u64', 'ptr', 'ptr', 'ptr', 'ptr'], returns: 'i32' },
  WaitForSingleObject: { args: ['u64', 'u32'], returns: 'u32' },
  CloseHandle: { args: ['u64'], returns: 'i32' },
  GetLastError: { args: [], returns: 'u32' },
} as const;
let kernel: Library<typeof api> | undefined;
let ownIdentity: string | undefined;

function inspect(pid: number): ProcessState | undefined {
  if (process.platform !== 'win32') return inspectPosixProcess(pid);
  if (process.arch !== 'x64' || !Number.isSafeInteger(pid) || pid < 1 || pid > 0xffffffff) return;
  const win = (kernel ??= dlopen('kernel32.dll', api)).symbols;
  const processHandle = win.OpenProcess(0x101000, 0, pid); // SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION
  if (!processHandle) return win.GetLastError() === 87 ? { stopped: true } : undefined;
  try {
    const times = Buffer.allocUnsafe(32);
    const p = ptr(times);
    if (!win.GetProcessTimes(processHandle, p, ptr(times, 8), ptr(times, 16), ptr(times, 24))) return;
    const wait = win.WaitForSingleObject(processHandle, 0);
    if (wait !== 0 && wait !== 258) return;
    return { identity: times.readBigUInt64LE().toString(), stopped: wait === 0 };
  } finally { win.CloseHandle(processHandle); }
}

export function processIdentity(pid: number): string {
  if (pid === process.pid && ownIdentity) return ownIdentity;
  const state = inspect(pid);
  if (!state?.identity || state.stopped) throw new Error(`Cannot establish live ${process.platform === 'win32' ? 'Windows' : process.platform} process identity for PID ${pid}.`);
  if (pid === process.pid) ownIdentity = state.identity;
  return state.identity;
}

/** PID presence alone cannot establish that the recorded executor still owns it. */
export function processOwnerState(pid: number, identity: string | undefined): 'active' | 'stopped' | 'unknown' {
  if (!identity || !/^[1-9]\d{0,19}$/.test(identity)) return 'unknown';
  try {
    const state = inspect(pid);
    if (state) return state.stopped || state.identity !== identity ? 'stopped' : 'active';
  } catch {
    // An unavailable kernel probe is not evidence of exit.
  }
  return 'unknown';
}

export function processStopped(pid: number, identity: string): boolean {
  return processOwnerState(pid, identity) === 'stopped';
}
