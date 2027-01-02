import { dlopen, ptr } from 'bun:ffi';
import { parentPort, workerData } from 'node:worker_threads';

const win = dlopen('kernel32.dll', {
  WriteFile: { args: ['u64', 'ptr', 'u32', 'ptr', 'ptr'], returns: 'i32' },
  GetLastError: { args: [], returns: 'u32' },
}).symbols;
const written = new Uint32Array(1);
const port = parentPort!;
port.on('message', (bytes: Uint8Array | null) => {
  if (!bytes) return port.close();
  for (let offset = 0; offset < bytes.length; offset += written[0]) {
    if (!win.WriteFile(workerData, ptr(bytes, offset), bytes.length - offset, ptr(written), null))
      return port.postMessage(win.GetLastError());
  }
  port.postMessage(0);
});
