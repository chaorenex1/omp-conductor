import { Database } from 'bun:sqlite';
import { dlopen } from 'bun:ffi';
import { strict as assert } from 'node:assert';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { inputHistoryTables } from '../src/storage/input-history.ts';
import { merklePageTable } from '../src/storage/merkle-pages.ts';
import { realIndexTables } from '../src/storage/real-index.ts';
import { versionTables } from '../src/storage/version-store.ts';
import { contentCatalogPath } from './content-interoperability-fixture.ts';
import { countRows, databasePath, inspectSqlite, pageStorage } from './scan-background-fixture.ts';

function disk(path: string) {
  const database = statSync(path, { throwIfNoEntry: false });
  const wal = statSync(`${path}-wal`, { throwIfNoEntry: false });
  const shm = statSync(`${path}-shm`, { throwIfNoEntry: false });
  return { databaseBytes: database?.size ?? 0, walBytes: wal?.size ?? 0, shmBytes: shm?.size ?? 0,
    allocatedBytes: process.platform === 'win32' ? null : ((database?.blocks ?? 0) + (wal?.blocks ?? 0) + (shm?.blocks ?? 0)) * 512 };
}

function filesAt(path: string, suffix?: string) {
  let count = 0, bytes = 0, allocatedBytes = 0;
  if (statSync(path, { throwIfNoEntry: false })) for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (!entry.isFile() || (suffix && !entry.name.endsWith(suffix))) continue;
    const info = statSync(join(path, entry.name));
    count++;
    bytes += info.size;
    allocatedBytes += info.blocks * 512;
  }
  return { files: count, bytes, allocatedBytes: process.platform === 'win32' ? null : allocatedBytes };
}

export function branchStorage(root: string) {
  const controlFile = databasePath(root), objectFile = contentCatalogPath(root), directory = dirname(controlFile);
  const controlDisk = disk(controlFile), objectDisk = disk(objectFile);
  const control = inspectSqlite(root, db => {
    const index = Object.fromEntries([...versionTables, ...realIndexTables, ...inputHistoryTables,
      'workspace_baselines', 'workspace_baseline_payloads', 'workspace_refs']
      .map(table => [table, countRows(db, table)]));
    return { index,
      snapshotBytes: db.query<{ bytes: number }, []>('SELECT length(CAST(snapshot AS BLOB)) AS bytes FROM goals ORDER BY id DESC LIMIT 1').get()!.bytes,
      immutablePages: index[merklePageTable] ? pageStorage(db) : null,
      legacySnapshotEntryBytes: index.workspace_version_snapshot_entries ?
        db.query<{ bytes: number }, []>('SELECT sum(length(CAST(body AS BLOB))) AS bytes FROM workspace_version_snapshot_entries').get()!.bytes : 0 };
  });
  using db = new Database(objectFile, { readonly: true, strict: true });
  const kinds = db.query<{ kind: number; objects: number; bodyBytes: number }, []>(
    'SELECT full_kind AS kind, count(*) AS objects, sum(size) AS bodyBytes FROM content_objects GROUP BY full_kind ORDER BY full_kind').all();
  const objects = { kinds, looseFiles: filesAt(join(directory, 'objects')) };
  const checkpoints = join(directory, 'checkpoints');
  return { control, controlDisk, objectDisk, objects, native: { manifests: filesAt(checkpoints, '.checkpoint'),
    receipts: filesAt(checkpoints, '.receipt'), tails: filesAt(checkpoints, '.tail') } };
}

const windowsApi = {
  OpenProcess: { args: ['u32', 'i32', 'u32'], returns: 'u64' },
  K32GetProcessMemoryInfo: { args: ['u64', 'ptr', 'u32'], returns: 'i32' },
  GetProcessHandleCount: { args: ['u64', 'ptr'], returns: 'i32' },
  CloseHandle: { args: ['u64'], returns: 'i32' },
} as const;
const darwinApi = { proc_pid_rusage: { args: ['i32', 'i32', 'ptr'], returns: 'i32' } } as const;

export function processObserver() {
  if (process.platform === 'win32') {
    assert.equal(process.arch, 'x64');
    const library = dlopen('kernel32.dll', windowsApi);
    const api = library.symbols;
    // PROCESS_MEMORY_COUNTERS on Windows x64.
    const data = Buffer.alloc(72), handles = new Uint32Array(1);
    data.writeUInt32LE(data.length);
    return { sample(pid: number) {
      const handle = api.OpenProcess(0x0410, 0, pid); // PROCESS_QUERY_INFORMATION | PROCESS_VM_READ
      assert(handle, `Cannot sample process ${pid}`);
      try {
        assert(api.K32GetProcessMemoryInfo(handle, data, data.length));
        assert(api.GetProcessHandleCount(handle, handles));
        return { pid, rssBytes: Number(data.readBigUInt64LE(16)), peakRssBytes: Number(data.readBigUInt64LE(8)),
          osHandlesSampled: handles[0], source: 'GetProcessMemoryInfo/GetProcessHandleCount' };
      } finally { api.CloseHandle(handle); }
    }, [Symbol.dispose]() { library.close(); } };
  }
  if (process.platform === 'darwin') {
    const library = dlopen('/usr/lib/libSystem.B.dylib', darwinApi);
    // rusage_info_v4; macOS exposes a lifetime footprint high water, not a peak RSS via this call.
    const data = Buffer.alloc(296);
    return { sample(pid: number) {
      assert.equal(library.symbols.proc_pid_rusage(pid, 4, data), 0, `Cannot sample process ${pid}`);
      return { pid, rssBytes: Number(data.readBigUInt64LE(64)), peakPhysicalFootprintBytes: Number(data.readBigUInt64LE(240)),
        source: 'proc_pid_rusage(RUSAGE_INFO_V4)' };
    }, [Symbol.dispose]() { library.close(); } };
  }
  assert.equal(process.platform, 'linux');
  return { sample(pid: number) {
    const status = readFileSync(`/proc/${pid}/status`, 'utf8');
    const kb = (field: string) => {
      const entry = new RegExp(`^${field}:\\s+(\\d+) kB$`, 'm').exec(status);
      assert(entry, `Missing ${field} for ${pid}`);
      return Number(entry[1]) * 1024;
    };
    return { pid, rssBytes: kb('VmRSS'), peakRssBytes: kb('VmHWM'),
      osHandlesSampled: readdirSync(`/proc/${pid}/fd`).length, source: 'procfs status/fd' };
  }, [Symbol.dispose]() {} };
}
