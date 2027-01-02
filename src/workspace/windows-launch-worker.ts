import { dlopen, ptr } from 'bun:ffi';
import { realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { providerPath } from '../../bin/workspace-component.mjs';

// Both the UAC prompt and synchronous pipe reads must stay off the host event loop.
const { executable, args, output } = workerData as { executable: string; args: string; output: bigint };
const kernel = dlopen('kernel32.dll', {
  CreateFileW: { args: ['ptr', 'u32', 'u32', 'ptr', 'u32', 'u32', 'ptr'], returns: 'u64' },
  CloseHandle: { args: ['u64'], returns: 'i32' },
  GetLastError: { args: [], returns: 'u32' },
  GetProcessId: { args: ['u64'], returns: 'u32' },
  PeekNamedPipe: { args: ['u64', 'ptr', 'u32', 'ptr', 'ptr', 'ptr'], returns: 'i32' },
  ReadFile: { args: ['u64', 'ptr', 'u32', 'ptr', 'ptr'], returns: 'i32' },
  GetExitCodeProcess: { args: ['u64', 'ptr'], returns: 'i32' },
  WaitForSingleObject: { args: ['u64', 'u32'], returns: 'u32' },
  GetSystemDirectoryW: { args: ['ptr', 'u32'], returns: 'u32' },
}).symbols;
const system = Buffer.alloc(520);
const length = kernel.GetSystemDirectoryW(ptr(system), 260);
if (!length || length >= 260) throw new Error('Cannot locate the Windows system directory.');
const directory = system.toString('utf16le', 0, length * 2);
const shell = dlopen(join(directory, 'shell32.dll'), { ShellExecuteExW: { args: ['ptr'], returns: 'i32' } }).symbols;
const com = dlopen(join(directory, 'ole32.dll'), {
  CoInitializeEx: { args: ['ptr', 'u32'], returns: 'i32' }, CoUninitialize: { args: [], returns: 'void' },
}).symbols;
const wide = (value: string) => Buffer.from(value + '\0', 'utf16le');

function launch() {
  const pins: bigint[] = [];
  const image = realpathSync.native(executable);
  if (!/^[a-z]:\\/i.test(image)) throw new Error('The workspace executable must be on a local drive.');
  if (com.CoInitializeEx(null, 6) < 0) throw new Error('Cannot initialize Windows elevation.');
  try {
    // Deny replacement of the checked image and its parent directories during UAC.
    for (let path = image; path !== dirname(path); path = dirname(path)) {
      const file = path === image;
      const pin = kernel.CreateFileW(ptr(wide(path)), 0x80, file ? 1 : 3, null, 3, 0x02200000, null);
      if (pin === 0xffffffffffffffffn) throw new Error(`Cannot pin workspace executable path (Win32 ${kernel.GetLastError()}).`);
      pins.push(pin);
    }
    if (realpathSync.native(providerPath()) !== image) throw new Error('Workspace executable changed during elevation.');
    const strings = [wide('runas'), wide(image), wide(args)];
    const info = Buffer.alloc(112); // SHELLEXECUTEINFOW, x64
    info.writeUInt32LE(info.length);
    info.writeUInt32LE(0x540, 4); // NOASYNC | NOCLOSEPROCESS | FLAG_NO_UI
    for (const [index, text] of [...strings, system].entries()) info.writeBigUInt64LE(BigInt(ptr(text)), 16 + 8 * index);
    if (!shell.ShellExecuteExW(ptr(info))) {
      const error = kernel.GetLastError();
      parentPort!.postMessage({ error });
      return 0n;
    }
    return info.readBigUInt64LE(104);
  } finally {
    for (const handle of pins) kernel.CloseHandle(handle);
    com.CoUninitialize();
  }
}

const handle = launch();
if (handle) {
  try {
    const pid = kernel.GetProcessId(handle);
    if (!pid) throw new Error('Windows did not identify the elevated workspace.');
    // Before the acknowledgement the host still holds a write handle. Check
    // process exit as well as pipe readiness so a failed launch cannot hang.
    const count = new Uint32Array(1);
    const deadline = performance.now() + 20_000;
    for (; ;) {
      if (!kernel.PeekNamedPipe(output, null, 0, null, ptr(count), null)) throw new Error('Cannot inspect workspace startup.');
      if (count[0] >= 4) break;
      const wait = kernel.WaitForSingleObject(handle, 10);
      if (wait !== 258) {
        const code = new Uint32Array(1);
        if (wait !== 0 || !kernel.GetExitCodeProcess(handle, ptr(code)))
          throw new Error(`Cannot observe Windows workspace startup (Win32 ${kernel.GetLastError()}).`);
        throw new Error(`Windows workspace exited before connecting (exit ${code[0]}). ` +
          'Run Conductor without elevation and approve the workspace prompt as the same Windows user.');
      }
      if (performance.now() >= deadline) throw new Error('Windows workspace connection timed out.');
    }
    const ack = new Uint32Array(1);
    if (!kernel.ReadFile(output, ptr(ack), 4, ptr(count), null) || count[0] !== 4 || ack[0] !== pid)
      throw new Error('Windows workspace process identity mismatch.');
    parentPort!.postMessage({ pid });
    const buffer = Buffer.allocUnsafe(65536);
    while (kernel.ReadFile(output, ptr(buffer), buffer.length, ptr(count), null) && count[0]) {
      const bytes = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + count[0]);
      parentPort!.postMessage(bytes, [bytes]);
    }
    const code = new Uint32Array(1);
    if (kernel.WaitForSingleObject(handle, 5000) !== 0 || !kernel.GetExitCodeProcess(handle, ptr(code)))
      throw new Error('Cannot confirm elevated workspace exit.');
    parentPort!.postMessage({ code: code[0] });
  } finally { kernel.CloseHandle(handle); }
}
