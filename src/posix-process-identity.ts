import { dlopen, read, type Library } from 'bun:ffi';
import { createHash } from 'node:crypto';
import { closeSync, readFileSync, readlinkSync } from 'node:fs';
import { constants as os } from 'node:os';

const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
export type ProcessState = { identity: string; stopped: boolean } | { identity?: undefined; stopped: true };
let bootId: string | undefined;

function identity(boot: string, pid: number, started: string) {
  // The recovery schema stores a positive uint64-sized decimal string, not the raw boot/start tuple.
  const number = createHash('sha256').update(`${process.platform}\0${boot}\0${pid}\0${started}`).digest().readBigUInt64LE();
  return (number || 1n).toString();
}

const pidfdApi = {
  syscall: { args: ['i64', 'i32', 'u32'], returns: 'i64' },
  __errno_location: { args: [], returns: 'ptr' },
} as const;
let linuxLibc: Library<typeof pidfdApi> | undefined;

function linuxMissing(pid: number) {
  // ENOENT from procfs alone can mean a hidden or inaccessible process (hidepid).
  // pidfd_open is a separate, signal-free kernel existence check. Its syscall
  // number is 434 on both supported Linux architectures, including older libc.
  const api = (linuxLibc ??= dlopen('libc.so.6', pidfdApi)).symbols;
  const errno = api.__errno_location();
  const fd = api.syscall(434n, pid, 0);
  if (fd >= 0n) { closeSync(Number(fd)); return false; }
  return !!errno && read.i32(errno) === os.errno.ESRCH;
}

function linux(pid: number): ProcessState | undefined {
  if (readlinkSync('/proc/self') !== String(process.pid)) return;
  let stat: string;
  try { stat = readFileSync(`/proc/${pid}/stat`, 'utf8'); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if ((code === 'ENOENT' || code === 'ESRCH') && linuxMissing(pid)) return { stopped: true };
    return;
  }
  // comm can contain spaces, newlines and parentheses. The remaining fields
  // after its final delimiter are state (field 3) and numbers.
  const close = stat.lastIndexOf(') ');
  if (close < 0 || !stat.startsWith(`${pid} (`)) return;
  const fields = stat.slice(close + 2).trimEnd().split(' ');
  const state = fields[0], start = fields[19];
  if (!/^[A-Za-z]$/.test(state) || !/^\d+$/.test(start)) return;
  const boot = bootId ?? readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  if (!uuid.test(boot)) return;
  bootId = boot;
  return { identity: identity(boot, pid, start), stopped: state === 'Z' || state === 'X' || state === 'x' };
}

const darwinApi = {
  proc_pidinfo: { args: ['i32', 'i32', 'u64', 'ptr', 'i32'], returns: 'i32' },
  sysctlbyname: { args: ['ptr', 'ptr', 'ptr', 'ptr', 'u64'], returns: 'i32' },
  __error: { args: [], returns: 'ptr' },
} as const;
let darwinLibc: Library<typeof darwinApi> | undefined;
const darwinBoot = Buffer.from('kern.bootsessionuuid\0');

function darwin(pid: number): ProcessState | undefined {
  const api = (darwinLibc ??= dlopen('/usr/lib/libSystem.B.dylib', darwinApi)).symbols;
  const info = Buffer.alloc(136); // struct proc_bsdinfo (LP64), PROC_PIDTBSDINFO
  const errno = api.__error();
  const bytes = api.proc_pidinfo(pid, 3, 0n, info, info.length);
  if (bytes <= 0) return errno && read.i32(errno) === os.errno.ESRCH ? { stopped: true } : undefined;
  if (bytes !== info.length || info.readUInt32LE(12) !== pid) return;
  const seconds = info.readBigUInt64LE(120), micros = info.readBigUInt64LE(128);
  if (!seconds || micros >= 1_000_000n) return;
  if (!bootId) {
    const result = Buffer.alloc(37), size = new BigUint64Array([37n]);
    if (api.sysctlbyname(darwinBoot, result, size, null, 0n) !== 0 || size[0] !== 37n || result[36] !== 0) return;
    const boot = result.toString('ascii', 0, 36);
    if (!uuid.test(boot)) return;
    bootId = boot;
  }
  return { identity: identity(bootId, pid, `${seconds}.${micros}`), stopped: info.readUInt32LE(4) === 5 }; // SZOMB
}

export function inspectPosixProcess(pid: number): ProcessState | undefined {
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > 0x7fffffff || (process.arch !== 'x64' && process.arch !== 'arm64')) return;
  try {
    if (process.platform === 'linux') return linux(pid);
    if (process.platform === 'darwin') return darwin(pid);
  } catch {
    // Missing kernel interfaces or inaccessible process information are not evidence of exit.
  }
}
