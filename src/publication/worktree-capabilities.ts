import { dlopen } from 'bun:ffi';
import { dirname, parse, resolve, toNamespacedPath } from 'node:path';
import { PosixProbeError, PosixWorktree, posixLeaseBounds, posixLossSignals, posixProtection, type PosixNameSample } from './posix-worktree.ts';

const SHARE_READ_WRITE = 0x3;
const LIST_DIRECTORY_AND_READ_ATTRIBUTES = 0x81;
const OPEN_EXISTING = 3;
const DIRECTORY_NO_REPARSE = 0x02200000; // BACKUP_SEMANTICS | OPEN_REPARSE_POINT
const INVALID_HANDLE = 0xffffffffffffffffn;
const FILE_ATTRIBUTE_DIRECTORY = 0x10;
const FILE_ATTRIBUTE_REPARSE_POINT = 0x400;
const FileAttributeTagInfo = 9;
const FileIdInfo = 18;

function openKernel() {
  return dlopen('kernel32.dll', {
    CreateFileW: { args: ['ptr', 'u32', 'u32', 'ptr', 'u32', 'u32', 'ptr'], returns: 'u64' },
    CloseHandle: { args: ['u64'], returns: 'i32' },
    GetFileInformationByHandleEx: { args: ['u64', 'u32', 'ptr', 'u32'], returns: 'i32' },
    GetVolumeInformationByHandleW: { args: ['u64', 'ptr', 'u32', 'ptr', 'ptr', 'ptr', 'ptr', 'u32'], returns: 'i32' },
    GetLastError: { args: [], returns: 'u32' },
  });
}

type Volume = { serial: string; fileSystem: string; flags: number };
type Directory = { path: string; fileId: string; volumeSerial: string; mountIdentity?: string };
type Issue = { path: string; reason: string; win32?: number; reparseTag?: number; errno?: number; signal?: typeof posixLossSignals[number] };

const requirements = {
  create: 'File CREATE_NEW (directory CreateDirectoryW) can reject a competing name; parent binding and the created object would still have to stay protected.',
  replace: 'A file ID and an atomic replacement are not a conditional replacement; both objects, their contents and the name binding would have to stay protected against writers and writable mappings.',
  move: 'A no-replace move only checks the destination name; source identity, both parent chains, destination and affected children would have to stay protected.',
  delete: 'A DELETE handle identifies the object, but does not preserve name absence after deletion or protect children of a directory.',
} as const;
const operations = ['create', 'replace', 'move', 'delete'] as const;
const lossSignals = ['share-conflict', 'volume-or-file-id-changed', 'reparse-point', 'handle-loss'] as const;
const ntfsLeaseBounds = 'A live lease guards supported names and the unnamed data stream only while its handles are retained. ' +
  'Attribute/ACL-only changes and deliberate FSCTL reparse tagging are not excluded; object type and content are rechecked ' +
  'before settlement. This is not an OS sandbox.';

export class DiskProtectionError extends Error {
  constructor(readonly code: 'BUSY' | 'STALE' | 'UNSUPPORTED' | 'PROTECTION_LOST', message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'DiskProtectionError';
  }
}

/** Live lease mechanisms, distinct from the read-only baseline probe below. */
export const ntfsProtection = {
  create: 'Exclusive relative NTFS create with retained object and parent handles',
  replace: 'In-place write through the verified handle; no write/delete sharing or writable mappings',
  delete: 'No-replace quarantine of the whole NTFS object, followed by an ACL-protected delete-pending name reservation',
  move: 'No-replace NTFS renames with both parent bindings, a retained source name reservation, and the same file ID at destination',
} as const;

export type WorktreeCapabilities = {
  root: string;
  platform: NodeJS.Platform;
  volume: Volume | null;
  parentChain: Directory[];
  issue: Issue | null;
  leaseBounds?: string;
  posixNames?: { method: 'kernel-relative-no-follow'; samples: PosixNameSample[] };
  operations: {
    operation: typeof operations[number];
    parentIdentity: string | null;
    expectedObject: 'must-be-absent' | 'unverified';
    mechanism: string;
    coveredWriters: string[];
    validUntil: 'probe-handle-close' | null;
    lossSignal: typeof lossSignals | typeof posixLossSignals;
    evidence: string;
    gap?: string;
    supported: false;
  }[];
};

function windowsProbe(root: string, parentChain: Directory[]) {
  const top = parse(root).root;
  if (!/^[a-z]:\\$/i.test(top) && !/^\\\\[^?.\\][^\\]*\\[^\\]+\\$/u.test(top)) {
    return { issue: { path: root, reason: 'Not a Win32 drive or UNC share path' } };
  }
  const paths = [root];
  while (paths.at(-1) !== top) paths.push(dirname(paths.at(-1)!));
  let kernel;
  try { kernel = openKernel(); }
  catch (error) { return { issue: { path: root, reason: `Windows handle APIs unavailable: ${String(error)}` } }; }
  const api = kernel.symbols;
  const handles: bigint[] = [];
  const attr = Buffer.alloc(8); // FILE_ATTRIBUTE_TAG_INFO
  const id = Buffer.alloc(24); // FILE_ID_INFO
  const failed = (path: string, method: string) => ({ issue: { path, reason: method, win32: api.GetLastError() } });
  try {
    while (paths.length) {
      const path = paths.pop()!;
      // Attribute-only opens do not establish share restrictions. Listing access makes this a real share check.
      const handle = api.CreateFileW(Buffer.from(`${toNamespacedPath(path)}\0`, 'utf16le'), LIST_DIRECTORY_AND_READ_ATTRIBUTES,
        SHARE_READ_WRITE, null, OPEN_EXISTING, DIRECTORY_NO_REPARSE, null);
      if (handle === INVALID_HANDLE) return failed(path, 'CreateFileW without FILE_SHARE_DELETE');
      handles.push(handle);
      if (!api.GetFileInformationByHandleEx(handle, FileAttributeTagInfo, attr, attr.length)) return failed(path, 'FileAttributeTagInfo');
      const attributes = attr.readUInt32LE(0);
      if (attributes & FILE_ATTRIBUTE_REPARSE_POINT) {
        return { issue: { path, reason: 'Reparse point in parent chain', reparseTag: attr.readUInt32LE(4) } };
      }
      if (!(attributes & FILE_ATTRIBUTE_DIRECTORY)) return { issue: { path, reason: 'Not a directory' } };
      if (!api.GetFileInformationByHandleEx(handle, FileIdInfo, id, id.length)) return failed(path, 'FileIdInfo');
      const volumeSerial = id.readBigUInt64LE().toString(16).padStart(16, '0');
      const fileId = id.toString('hex', 8);
      if (!id.readBigUInt64LE(8) && !id.readBigUInt64LE(16)) return { issue: { path, reason: 'Empty file ID' } };
      if (parentChain.length && volumeSerial !== parentChain[0].volumeSerial) {
        return { issue: { path, reason: 'Volume changed inside parent chain' } };
      }
      parentChain.push({ path, fileId, volumeSerial });
    }
    const name = Buffer.alloc(261 * 2);
    const flags = new Uint32Array(1);
    if (!api.GetVolumeInformationByHandleW(handles.at(-1)!, null, 0, null, null, flags, name, name.length / 2)) {
      return failed(root, 'GetVolumeInformationByHandleW');
    }
    return { volume: { serial: parentChain.at(-1)!.volumeSerial, fileSystem: name.toString('utf16le').split('\0', 1)[0], flags: flags[0] } };
  } finally {
    while (handles.length) api.CloseHandle(handles.pop()!);
    kernel.close();
  }
}

function posixProbe(root: string, parentChain: Directory[]) {
  try {
    const directories = new PosixWorktree(root, dir => parentChain.push(dir));
    try {
      const volume = directories.volume();
      const names = directories.nameSamples();
      directories.verify();
      return { volume, names };
    } finally { directories.close(); }
  } catch (error) {
    const issue: Issue = error instanceof PosixProbeError
      ? { path: error.path, reason: error.message, errno: error.errno, signal: error.signal }
      : { path: root, reason: String(error), signal: 'probe-unavailable' };
    return { issue };
  }
}

/** Read-only registration of observations on the real tree, never a write authorization or a retained lease. */
export function worktreeCapabilities(root: string): WorktreeCapabilities {
  root = resolve(root);
  const platform = process.platform;
  const parentChain: Directory[] = [];
  const posix = platform === 'linux' || platform === 'darwin';
  const { issue, volume, names }: { issue?: Issue; volume?: Volume; names?: PosixNameSample[] } = platform === 'win32'
    ? windowsProbe(root, parentChain)
    : posix ? posixProbe(root, parentChain)
      : { issue: { path: root, reason: `No real-worktree protection probe on ${platform}` } };
  const parent = parentChain.at(-1);
  const parentIdentity = parent?.path === root && (!posix || !issue) ? `${parent.mountIdentity ?? parent.volumeSerial}:${parent.fileId}` : null;
  return {
    root, platform, volume: volume ?? null, parentChain, issue: issue ?? null,
    ...(posix ? { leaseBounds: posixLeaseBounds } : volume?.fileSystem === 'NTFS' ? { leaseBounds: ntfsLeaseBounds } : {}),
    ...(names && { posixNames: { method: 'kernel-relative-no-follow', samples: names } }),
    operations: operations.map(operation => ({
      operation, parentIdentity, expectedObject: operation === 'create' ? 'must-be-absent' : 'unverified',
      mechanism: posix ? posixProtection[operation].mechanism : requirements[operation], coveredWriters: [],
      validUntil: !posix && parentIdentity ? 'probe-handle-close' : null, lossSignal: posix ? posixLossSignals : lossSignals,
      evidence: issue ? 'probe-incomplete' : posix
        ? 'No-follow dirfds sampled against volume, name, and parent; no write primitive or continuous lease was tested on this worktree'
        : 'ancestor handles acquired without FILE_SHARE_DELETE and released before return',
      ...(posix && { gap: posixProtection[operation].gap }),
      supported: false,
    })),
  };
}
