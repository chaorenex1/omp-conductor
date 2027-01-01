import { dlopen, ptr } from 'bun:ffi';
import { readFileSync, readdirSync, statSync, utimesSync } from 'node:fs';
import { join } from 'node:path';

type Probe = { path: string; directory: boolean; verified: boolean };

export function captureAccessTripwire(root: string, paths: readonly string[]) {
  const probes: Probe[] = [];
  const release: (() => void)[] = [];
  const compare: (() => void)[] = [];
  const win = process.platform === 'win32' ? dlopen('kernel32.dll', {
    CreateFileW: { args: ['ptr', 'u32', 'u32', 'ptr', 'u32', 'u32', 'ptr'], returns: 'u64' },
    CloseHandle: { args: ['u64'], returns: 'bool' },
  }) : undefined;
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    try { for (const dispose of release.reverse()) dispose(); }
    finally { win?.close(); }
  }
  try {
    for (const path of paths) {
      const target = join(root, path);
      const info = statSync(target);
      const directory = info.isDirectory();
      const read = () => directory ? readdirSync(target) : readFileSync(target);
      if (win) {
        const handle = win.symbols.CreateFileW(ptr(Buffer.from(`${target}\0`, 'utf16le')), directory ? 1 : 0x80000000, 0, null, 3,
          directory ? 0x02000000 : 0, null);
        if (handle === 0xffffffffffffffffn) throw new Error(`Cannot establish read-sharing tripwire: ${target}`);
        release.push(() => { win.symbols.CloseHandle(handle); });
        let verified = false;
        try { read(); }
        catch (error) {
          if (!['EPERM', 'EBUSY', 'EACCES', 'UNKNOWN'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
          verified = true;
        }
        probes.push({ path, directory, verified });
      } else {
        const old = new Date('2000-01-01T00:00:00Z');
        utimesSync(target, old, info.mtime);
        release.push(() => utimesSync(target, info.atime, info.mtime));
        const beforeCalibration = statSync(target).atimeMs;
        read();
        const verified = statSync(target).atimeMs !== beforeCalibration;
        utimesSync(target, old, info.mtime);
        const armed = statSync(target).atimeMs;
        if (verified) compare.push(() => {
          if (statSync(target).atimeMs !== armed) throw new Error(`Baseline startup read forbidden working-tree input: ${target}`);
        });
        probes.push({ path, directory, verified });
      }
    }
  } catch (error) {
    close();
    throw error;
  }
  return {
    finish() {
      try { for (const assert of compare) assert(); }
      finally { close(); }
      return { method: win ? 'Win32 deny-read sharing' : 'calibrated access-time witness', probes };
    },
    [Symbol.dispose]: close,
  };
}
