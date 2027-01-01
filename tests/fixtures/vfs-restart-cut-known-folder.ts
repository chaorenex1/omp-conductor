import assert from 'node:assert/strict';
import { dlopen, toArrayBuffer } from 'bun:ffi';
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

assert(process.platform === 'win32' && process.arch === 'x64');
const shell = dlopen('shell32.dll', { SHGetKnownFolderPath: { args: ['ptr', 'u32', 'ptr', 'ptr'], returns: 'i32' } });
try {
  const ole = dlopen('ole32.dll', { CoTaskMemFree: { args: ['ptr'], returns: 'void' } });
  try {
    const kernel = dlopen('kernel32.dll', { lstrlenW: { args: ['ptr'], returns: 'i32' } });
    try {
      // FOLDERID_LocalAppData in Win32 memory order; KF_FLAG_DONT_VERIFY is the provider's flag.
      const folderId = Buffer.from('8527b3f1ba6fcf4f9d557b8e7f157091', 'hex');
      const result = Buffer.alloc(8);
      const status = shell.symbols.SHGetKnownFolderPath(folderId, 0x4000, null, result);
      assert.equal(status, 0, 'Cannot resolve FOLDERID_LocalAppData in the disposable child environment');
      const address = result.readBigUInt64LE();
      assert(address);
      try {
        const length = kernel.symbols.lstrlenW(address);
        assert(length > 0 && length < 32768, 'Invalid LocalAppData path length');
        const directory = Buffer.from(toArrayBuffer(Number(address), 0, length * 2)).toString('utf16le');
        assert(isAbsolute(directory));
        const roots = [...new Set([join(directory, 'Temp'), directory].flatMap(path =>
          lstatSync(path, { throwIfNoEntry: false })?.isDirectory() ? [realpathSync.native(path)] : []))];
        assert(roots.length > 0, 'No existing LocalAppData candidate backing directory');
        process.stdout.write(`${JSON.stringify({ directory, roots })}\n`);
      } finally { ole.symbols.CoTaskMemFree(address); }
    } finally { kernel.close(); }
  } finally { ole.close(); }
} finally { shell.close(); }
