import { dlopen, ptr, type Library, type Pointer } from 'bun:ffi';
import { createHash } from 'node:crypto';
import { DiskProtectionError } from './worktree-capabilities.ts';

const readData = 0x1; // FILE_READ_DATA / FILE_LIST_DIRECTORY
const writeData = 0x2;
const readAttributes = 0x80;
const deleteAccess = 0x10000;
const readControl = 0x20000;
const synchronize = 0x100000;
const shareRead = 0x1;
const absent = 0xc0000034; // STATUS_OBJECT_NAME_NOT_FOUND
const invalidHandle = 0xffffffffffffffffn;
const readonly = 0x1;
const directoryAttribute = 0x10;
const reparse = 0x400;
const basicInfo = 0;
const standardInfo = 1;
const dispositionInfo = 4;
const fileIdInfo = 18;
const nativeOpen = {
  NtCreateFile: { args: ['ptr', 'u32', 'ptr', 'ptr', 'ptr', 'u32', 'u32', 'u32', 'u32', 'ptr', 'u32'], returns: 'i32' },
  NtQueryInformationFile: { args: ['u64', 'ptr', 'ptr', 'u32', 'u32'], returns: 'i32' },
  NtSetInformationFile: { args: ['u64', 'ptr', 'ptr', 'u32', 'u32'], returns: 'i32' },
} as const;
const kernelApi = {
  CloseHandle: { args: ['u64'], returns: 'i32' },
  CreateFileW: { args: ['ptr', 'u32', 'u32', 'ptr', 'u32', 'u32', 'ptr'], returns: 'u64' },
  CreateMutexW: { args: ['ptr', 'i32', 'ptr'], returns: 'u64' },
  FlushFileBuffers: { args: ['u64'], returns: 'i32' },
  GetFileInformationByHandleEx: { args: ['u64', 'u32', 'ptr', 'u32'], returns: 'i32' },
  GetFinalPathNameByHandleW: { args: ['u64', 'ptr', 'u32', 'u32'], returns: 'u32' },
  GetDriveTypeW: { args: ['ptr'], returns: 'u32' },
  GetDiskFreeSpaceExW: { args: ['ptr', 'ptr', 'ptr', 'ptr'], returns: 'i32' },
  GetLastError: { args: [], returns: 'u32' },
  GetVolumeInformationByHandleW: { args: ['u64', 'ptr', 'u32', 'ptr', 'ptr', 'ptr', 'ptr', 'u32'], returns: 'i32' },
  LocalFree: { args: ['u64'], returns: 'u64' },
  ReadFile: { args: ['u64', 'ptr', 'u32', 'ptr', 'ptr'], returns: 'i32' },
  ReleaseMutex: { args: ['u64'], returns: 'i32' },
  SetEndOfFile: { args: ['u64'], returns: 'i32' },
  SetFileInformationByHandle: { args: ['u64', 'u32', 'ptr', 'u32'], returns: 'i32' },
  SetFilePointerEx: { args: ['u64', 'i64', 'ptr', 'u32'], returns: 'i32' },
  SetLastError: { args: ['u32'], returns: 'void' },
  WriteFile: { args: ['u64', 'ptr', 'u32', 'ptr', 'ptr'], returns: 'i32' },
} as const;

const securityApi = {
  AccessCheck: { args: ['ptr', 'u64', 'u32', 'ptr', 'ptr', 'ptr', 'ptr', 'ptr'], returns: 'i32' },
  ConvertStringSecurityDescriptorToSecurityDescriptorW: { args: ['ptr', 'u32', 'ptr', 'ptr'], returns: 'i32' },
  CreatePrivateObjectSecurityEx: { args: ['ptr', 'ptr', 'ptr', 'ptr', 'i32', 'u32', 'u64', 'ptr'], returns: 'i32' },
  DestroyPrivateObjectSecurity: { args: ['ptr'], returns: 'i32' },
  DuplicateToken: { args: ['u64', 'u32', 'ptr'], returns: 'i32' },
  GetKernelObjectSecurity: { args: ['u64', 'u32', 'ptr', 'u32', 'ptr'], returns: 'i32' },
  OpenProcessToken: { args: ['u64', 'u32', 'ptr'], returns: 'i32' },
  OpenThreadToken: { args: ['u64', 'u32', 'i32', 'ptr'], returns: 'i32' },
} as const;

const fileGenericMapping = new Uint32Array([0x120089, 0x120116, 0x1200a0, 0x1f01ff]);

const wide = (text: string) => Buffer.from(`${text}\0`, 'utf16le');

export type NtfsObject = { handle: bigint; path: string; identity: string; fileId: string; volume: string; directory: boolean };
export type NtfsInheritedDirectory = { path: string; descriptor: Pointer };
type Access = 'read' | 'inspect' | 'catalog' | 'content-directory' | 'replace' | 'retire' | 'create' | 'reservation' | 'stage';

export class NtfsHandles {
  #native = dlopen('ntdll.dll', nativeOpen);
  #kernel: Library<typeof kernelApi>;
  #security?: Library<typeof securityApi>;
  #token?: bigint;
  #handles: bigint[] = [];
  #mutex?: { handle: bigint; key: string };
  #reservationSecurity?: bigint;
  #projectedSecurity: Buffer[] = [];
  #result = Buffer.alloc(16);
  #info = Buffer.alloc(40);
  #path = Buffer.alloc(65536);
  #chunk?: Buffer;

  constructor() {
    try { this.#kernel = dlopen('kernel32.dll', kernelApi); }
    catch (error) { this.#native.close(); throw error; }
  }

  #win(path: string, operation: string): never {
    const code = this.#kernel.symbols.GetLastError();
    throw new DiskProtectionError(code === 32 || code === 33 ? 'BUSY' : code === 2 || code === 3 ? 'STALE' : 'UNSUPPORTED',
      `${operation} failed for ${path} (Win32 ${code})`);
  }

  #nt(path: string, operation: string, status: number): never {
    const code = status >>> 0;
    throw new DiskProtectionError(code === 0xc0000043 || code === 0xc0000054 ? 'BUSY' :
      code === absent || code === 0xc0000035 || code === 0xc000003a || code === 0xc0000056 || code === 0xc0000279 ?
        'STALE' : 'UNSUPPORTED', `${operation} failed for ${path} (NTSTATUS 0x${code.toString(16)})`);
  }

  #query(handle: bigint, path: string, kind: number, size: number, buffer = this.#info) {
    if (!this.#kernel.symbols.GetFileInformationByHandleEx(handle, kind, buffer, size)) this.#win(path, `Query file information (${kind})`);
    return buffer;
  }

  #identity(handle: bigint, path: string) {
    const attributes = this.#query(handle, path, basicInfo, 40).readUInt32LE(32);
    if (attributes & reparse) throw new Error(`Reparse point in protected path: ${path}`);
    const id = this.#query(handle, path, fileIdInfo, 24);
    const serial = id.readBigUInt64LE();
    const inode = id.readBigUInt64LE(8);
    if (!inode || id.readBigUInt64LE(16)) throw new Error(`Not an NTFS 64-bit file identity: ${path}`);
    return { attributes, identity: `${serial & 0xffffffffn}:${inode}`,
      fileId: id.toString('hex', 8, 24), volume: serial.toString(16).padStart(16, '0') };
  }

  volumePath(object: NtfsObject) {
    return this.#name(object.handle, object.path, 1); // VOLUME_NAME_GUID
  }

  #name(handle: bigint, path: string, flags: number) {
    const size = this.#kernel.symbols.GetFinalPathNameByHandleW(handle, this.#path, this.#path.length / 2, flags);
    if (!size || size >= this.#path.length / 2) this.#win(path, 'Read normalized NTFS name');
    return this.#path.toString('utf16le', 0, size * 2);
  }

  #object(handle: bigint, path: string, directory: boolean): NtfsObject {
    const { attributes, identity, fileId, volume } = this.#identity(handle, path);
    if (Boolean(attributes & directoryAttribute) !== directory) throw new Error(`Object type changed at ${path}`);
    return { handle, path, identity, fileId, volume, directory };
  }

  #simpleNamespace(handle: bigint, path: string) {
    // FileCaseSensitiveInformation; a case-sensitive namespace is not the virtual view's namespace.
    const status = this.#native.symbols.NtQueryInformationFile(handle, this.#result, this.#info, 4, 71);
    if (status < 0) this.#nt(path, 'Query NTFS directory case sensitivity', status);
    if (this.#info.readUInt32LE()) throw new Error(`Case-sensitive NTFS directory is unsupported: ${path}`);
  }

  #openDrive(path: string) {
    const name = wide(path);
    const api = this.#kernel.symbols;
    if (api.GetDriveTypeW(name) !== 3) throw new Error(`Original worktree is not on a fixed local drive: ${path}`);
    const handle = api.CreateFileW(wide(`\\\\?\\${path}`), readData | readAttributes | readControl, shareRead, null, 3, 0x02200000, null);
    if (handle === invalidHandle) this.#win(path, 'Open local drive root');
    return handle;
  }

  drive(path: string): NtfsObject {
    const handle = this.#openDrive(path);
    this.#handles.push(handle);
    const object = this.#object(handle, path, true);
    if (!/^\\\\\?\\Volume\{[0-9a-f-]+\}\\$/i.test(this.volumePath(object))) throw new Error(`Not a physical volume root: ${path}`);
    const type = Buffer.alloc(32);
    if (!this.#kernel.symbols.GetVolumeInformationByHandleW(handle, null, 0, null, null, null, type, type.length / 2)) {
      this.#win(path, 'Read filesystem type');
    }
    if (type.toString('utf16le').split('\0', 1)[0] !== 'NTFS') throw new Error(`Original worktree protection requires NTFS: ${path}`);
    this.#simpleNamespace(handle, path);
    return object;
  }

  checkDrive(drive: NtfsObject) {
    const handle = this.#openDrive(drive.path);
    try {
      const current = this.#identity(handle, drive.path);
      if (current.fileId !== drive.fileId || current.volume !== drive.volume || current.identity !== drive.identity) {
        throw new Error(`Original drive binding changed: ${drive.path}`);
      }
    } finally { this.#closeHandle(handle, drive.path); }
  }

  serialize(worktree: NtfsObject) {
    const key = `Global\\OMPConductor.NTFS.${worktree.volume}.${worktree.fileId}`;
    const api = this.#kernel.symbols;
    const name = wide(key);
    api.SetLastError(0);
    const handle = api.CreateMutexW(null, 1, name);
    const status = api.GetLastError();
    if (handle === 0n) this.#win(worktree.path, 'Open original worktree publication mutex');
    // Acquire only by creation. Waiting on an existing mutex would allow
    // recursive ownership on the same OS thread, even across module instances.
    if (status === 183) { // ERROR_ALREADY_EXISTS
      this.#closeHandle(handle, worktree.path);
      throw new DiskProtectionError('BUSY', 'Original worktree is busy with another publication window');
    }
    this.#mutex = { handle, key };
  }

  #securitySymbols() {
    return (this.#security ??= dlopen('advapi32.dll', securityApi)).symbols;
  }

  prepareReservations() {
    if (this.#reservationSecurity !== undefined) return;
    // A protected DACL with no grants, including no implicit owner WRITE_DAC.
    // The creator's initial handle can delete; other handles cannot add ADS.
    if (!this.#securitySymbols().ConvertStringSecurityDescriptorToSecurityDescriptorW(wide('D:P(D;;GA;;;OW)'), 1, this.#result, null)) {
      this.#win('NTFS absence reservation', 'Build restricted security descriptor');
    }
    this.#reservationSecurity = this.#result.readBigUInt64LE();
  }

  #accessToken(path: string) {
    const api = this.#securitySymbols();
    if (this.#token === undefined) {
      // AccessCheck needs an impersonation token; honor the active thread token.
      if (!api.OpenThreadToken(0xfffffffffffffffen, 0xa, 1, this.#result)) {
        if (this.#kernel.symbols.GetLastError() !== 1008 || !api.OpenProcessToken(invalidHandle, 0xa, this.#result)) {
          this.#win(path, 'Open current token for NTFS access check');
        }
      }
      const token = this.#result.readBigUInt64LE();
      try {
        if (!api.DuplicateToken(token, 2, this.#result)) this.#win(path, 'Duplicate current token for NTFS access check');
        this.#token = this.#result.readBigUInt64LE();
        this.#handles.push(this.#token);
      } finally { this.#closeHandle(token, path); }
    }
    return this.#token;
  }

  #directorySecurity(parent: NtfsObject | NtfsInheritedDirectory) {
    if ('descriptor' in parent) return parent.descriptor;
    if (!this.#securitySymbols().GetKernelObjectSecurity(parent.handle, 7, this.#path, this.#path.length, this.#result)) {
      this.#win(parent.path, 'Read NTFS directory security descriptor');
    }
    return this.#path;
  }

  inheritDirectory(parent: NtfsObject | NtfsInheritedDirectory, path: string): NtfsInheritedDirectory {
    const token = this.#accessToken(path);
    const address = Buffer.alloc(8);
    // Use the caller's owner/group defaults and the Windows DACL inheritance
    // algorithm; in particular, an inherit-only deny can become effective here.
    if (!this.#securitySymbols().CreatePrivateObjectSecurityEx(this.#directorySecurity(parent),
      null, address, null, 1, 1, token, fileGenericMapping)) {
      this.#win(path, 'Project inherited NTFS directory permissions');
    }
    this.#projectedSecurity.push(address);
    return { path, descriptor: Number(address.readBigUInt64LE()) as Pointer };
  }

  checkAdds(parent: NtfsObject | NtfsInheritedDirectory, access: number) {
    const token = this.#accessToken(parent.path);
    const privileges = Buffer.alloc(256);
    const size = new Uint32Array([privileges.length]);
    const allowed = new Uint32Array(1);
    if (!this.#securitySymbols().AccessCheck(this.#directorySecurity(parent), token,
      access, fileGenericMapping, privileges, size, this.#result, allowed)) {
      this.#win(parent.path, 'Check NTFS destination permissions');
    }
    if (!allowed[0]) throw new DiskProtectionError('UNSUPPORTED', `Insufficient original directory permissions: ${parent.path}`);
  }

  checkSpace(drive: NtfsObject, growth: bigint) {
    const volume = this.volumePath(drive);
    if (!this.#kernel.symbols.GetDiskFreeSpaceExW(wide(volume), this.#result, null, null)) {
      this.#win(drive.path, 'Read available NTFS disk quota');
    }
    if (this.#result.readBigUInt64LE() < growth) throw new DiskProtectionError('UNSUPPORTED', 'Insufficient NTFS quota for the planned batch');
  }

  #open(parent: NtfsObject, leaf: string, path: string, access: Access, directory?: boolean) {
    const chars = Buffer.from(leaf, 'utf16le');
    // x64 UNICODE_STRING, OBJECT_ATTRIBUTES, and IO_STATUS_BLOCK. All names
    // are single components, relative to an already pinned directory handle.
    const name = Buffer.alloc(16);
    name.writeUInt16LE(chars.length);
    name.writeUInt16LE(chars.length, 2);
    name.writeBigUInt64LE(BigInt(ptr(chars)), 8);
    const attributes = Buffer.alloc(48);
    attributes.writeUInt32LE(48);
    attributes.writeBigUInt64LE(parent.handle, 8);
    attributes.writeBigUInt64LE(BigInt(ptr(name)), 16);
    attributes.writeUInt32LE(0x1040, 24); // OBJ_DONT_REPARSE | OBJ_CASE_INSENSITIVE
    const temporary = access === 'reservation' || access === 'stage';
    if (temporary) attributes.writeBigUInt64LE(this.#reservationSecurity!, 32);
    const out = Buffer.alloc(8);
    const create = access === 'create' || temporary;
    const writable = !directory && (access === 'create' || access === 'replace' || access === 'retire' || access === 'stage');
    const remove = access === 'retire' || temporary;
    const desired = readAttributes | synchronize | (access === 'inspect' || access === 'catalog' ? 0 : readData) |
      (writable ? writeData : 0) | (remove ? deleteAccess : 0) | (directory ? readControl : 0);
    // OPEN_REPARSE_POINT | SYNCHRONOUS_IO_NONALERT; WRITE_THROUGH for changes.
    // DELETE_ON_CLOSE also releases an unfinished reservation or private output on process exit.
    const options = 0x200020 | (directory === undefined ? 0 : directory ? 1 : 0x40) |
      (access !== 'stage' && (create || writable) ? 2 : 0) | (temporary ? 0x1000 : 0);
    // A catalog handle pins the name but must allow ordinary SQLite reads/writes.
    const share = remove ? 0 : access === 'content-directory' || access === 'catalog' ? 3 : access === 'inspect' ? 7 : shareRead;
    const status = this.#native.symbols.NtCreateFile(out, desired, attributes, this.#result, null, 0x80,
      share, create ? 2 : 1, options, null, 0);
    if ((status >>> 0) === absent && !create) return;
    if (status < 0) this.#nt(path, create ? 'Exclusive NTFS create' : 'Open protected NTFS object', status);
    return out.readBigUInt64LE();
  }

  assertAbsent(parent: NtfsObject, leaf: string, path: string) {
    const handle = this.#open(parent, leaf, path, 'read');
    if (handle === undefined) return;
    this.#closeHandle(handle, path);
    throw new DiskProtectionError('STALE', `Expected absent original path: ${path}`);
  }

  child(parent: NtfsObject, leaf: string, path: string, directory: boolean, access: Access, exactName = true) {
    const object = this.find(parent, leaf, path, directory, access, exactName);
    if (!object) throw new DiskProtectionError('STALE', `Missing protected NTFS object: ${path}`);
    return object;
  }

  find(parent: NtfsObject, leaf: string, path: string, directory: boolean, access: Access, exactName = true) {
    const handle = this.#open(parent, leaf, path, access, directory);
    if (handle === undefined) return;
    this.#handles.push(handle);
    const object = this.#object(handle, path, directory);
    if (object.volume !== parent.volume) throw new Error(`Volume changed inside original worktree at ${path}`);
    if (exactName && this.#name(handle, path, 4).split('\\').at(-1) !== leaf) { // VOLUME_NAME_NONE
      throw new DiskProtectionError('STALE', `NTFS name differs from the planned path (case or short-name alias): ${path}`);
    }
    if (access !== 'reservation') this.check(object, false, access === 'retire' || access === 'replace');
    return object;
  }

  changeStamp(object: NtfsObject) {
    const info = this.#query(object.handle, object.path, basicInfo, 40);
    return `${info.readBigInt64LE(16)}:${info.readBigInt64LE(24)}:${info.readUInt32LE(32)}`;
  }

  check(object: NtfsObject, pending: boolean, modifying = false) {
    const { handle, path } = object;
    const current = this.#identity(handle, path);
    if (current.identity !== object.identity || current.fileId !== object.fileId || current.volume !== object.volume ||
        Boolean(current.attributes & directoryAttribute) !== object.directory) throw new Error(`Physical identity changed at ${path}`);
    if (modifying && current.attributes & readonly) throw new Error(`Read-only original object: ${path}`);
    const standard = this.#query(handle, path, standardInfo, 24);
    if (Boolean(standard[20]) !== pending) throw new Error(`Unexpected NTFS delete-pending state at ${path}`);
    if (!object.directory && !pending && standard.readUInt32LE(16) !== 1) throw new Error(`Hard-linked original object: ${path}`);
    const size = standard.readBigInt64LE(8);
    if (object.directory) this.#simpleNamespace(handle, path);
    return size;
  }

  rename(object: NtfsObject, parent: NtfsObject, leaf: string, path: string) {
    const name = Buffer.from(leaf, 'utf16le');
    const data = Buffer.alloc(20 + name.length);
    // FILE_RENAME_INFORMATION, ReplaceIfExists = FALSE. No name is overwritten.
    data.writeBigUInt64LE(parent.handle, 8);
    data.writeUInt32LE(name.length, 16);
    name.copy(data, 20);
    const status = this.#native.symbols.NtSetInformationFile(object.handle, this.#result, data, data.length, 10);
    if (status < 0) this.#nt(path, `Rename protected original from ${object.path}`, status);
    object.path = path;
    // The retained handle may report its original opened name after a rename.
    // Re-open attributes on the destination relative to the guarded parent.
    const observed = this.#open(parent, leaf, path, 'inspect', false);
    if (observed === undefined) throw new Error(`Renamed NTFS name is missing: ${path}`);
    try {
      const actual = this.#identity(observed, path);
      if (actual.fileId !== object.fileId || actual.volume !== object.volume ||
          this.#name(observed, path, 4).split('\\').at(-1) !== leaf) {
        throw new Error(`Renamed NTFS binding did not match: ${path}`);
      }
    } finally { this.#closeHandle(observed, path); }
    if (!this.#kernel.symbols.FlushFileBuffers(object.handle)) this.#win(path, 'Flush NTFS rename');
  }

  retireObject(object: NtfsObject) {
    this.check(object, false, true);
    this.#result[0] = 1;
    if (!this.#kernel.symbols.SetFileInformationByHandle(object.handle, dispositionInfo, this.#result, 1)) {
      this.#win(object.path, 'Retire unreferenced workspace object');
    }
    this.check(object, true);
  }

  reserveAbsent(parent: NtfsObject, leaf: string, path: string) {
    const object = this.child(parent, leaf, path, false, 'reservation', false);
    this.#result[0] = 1;
    if (!this.#kernel.symbols.SetFileInformationByHandle(object.handle, dispositionInfo, this.#result, 1)) {
      this.#win(path, 'Reserve original name in delete-pending state');
    }
    this.check(object, true);
    return object;
  }

  #seek(object: NtfsObject) {
    if (!this.#kernel.symbols.SetFilePointerEx(object.handle, 0n, null, 0)) this.#win(object.path, 'Seek protected file');
  }

  readWindows(object: NtfsObject, count: number, visit: (bytes: Buffer) => void) {
    if (!count) return;
    const api = this.#kernel.symbols;
    const chunk = this.#chunk ??= Buffer.allocUnsafe(256 * 1024);
    this.#seek(object);
    while (count) {
      if (!api.ReadFile(object.handle, chunk, Math.min(count, chunk.length), this.#result, null)) this.#win(object.path, 'Read protected file');
      const read = this.#result.readUInt32LE();
      if (!read) throw new Error(`Unexpected end of original file: ${object.path}`);
      visit(read === chunk.length ? chunk : chunk.subarray(0, read));
      count -= read;
    }
  }

  hash(object: NtfsObject, size: number) {
    const hash = createHash('sha256');
    this.readWindows(object, size, bytes => hash.update(bytes));
    return hash.digest('hex');
  }

  #write(object: NtfsObject, bytes: Buffer) {
    if (!this.#kernel.symbols.WriteFile(object.handle, bytes, bytes.length, this.#result, null)) this.#win(object.path, 'Write protected file');
    if (this.#result.readUInt32LE() !== bytes.length) throw new Error(`Short write to protected file: ${object.path}`);
  }

  withStagedContent<T>(parent: NtfsObject, size: number, digest: string, stream: (write: (bytes: Buffer) => void) => void,
    install: (source: NtfsObject) => T, signal?: AbortSignal): T {
    this.prepareReservations();
    const leaf = `install-${crypto.randomUUID()}`;
    const path = `${parent.path}/${leaf}`;
    const handle = this.#open(parent, leaf, path, 'stage', false)!;
    try {
      const source = this.#object(handle, path, false);
      let length = 0;
      stream(bytes => {
        if (bytes.length > size - length) throw new Error(`Staged output exceeds planned size: ${digest}`);
        this.#write(source, bytes);
        length += bytes.length;
      });
      // The producer validates its complete source before returning. Verify what
      // actually reached the private handle before authorizing any worktree effect.
      if (!this.#kernel.symbols.FlushFileBuffers(handle)) this.#win(path, 'Flush protected staging file');
      const actual = this.check(source, false);
      if (source.volume !== parent.volume || length !== size || actual !== BigInt(size) || this.hash(source, size) !== digest) {
        throw new Error(`Staged output verification failed: ${digest}`);
      }
      signal?.throwIfAborted();
      return install(source);
    } finally { this.#closeHandle(handle, path); }
  }

  install(object: NtfsObject, source: NtfsObject | Buffer, size: number) {
    const api = this.#kernel.symbols;
    const previousSize = this.#query(object.handle, object.path, standardInfo, 24).readBigInt64LE(8);
    // A read-only view can survive compatible share checks and prevent an EOF
    // change. Attempt a shrink before writing any replacement bytes.
    if (BigInt(size) < previousSize &&
        (!api.SetFilePointerEx(object.handle, BigInt(size), null, 0) || !api.SetEndOfFile(object.handle))) {
      this.#win(object.path, 'Truncate protected file');
    }
    this.#seek(object);
    if (!Buffer.isBuffer(source)) this.readWindows(source, size, bytes => this.#write(object, bytes));
    else if (size) this.#write(object, source);
    if (!api.FlushFileBuffers(object.handle)) this.#win(object.path, 'Durably install protected file');
  }

  #closeHandle(handle: bigint, path: string) {
    if (!this.#kernel.symbols.CloseHandle(handle)) this.#win(path, 'Close protected handle');
  }

  close() {
    let failure: unknown;
    while (this.#handles.length) {
      try { this.#closeHandle(this.#handles.pop()!, 'original worktree'); }
      catch (error) { failure ??= error; }
    }
    if (this.#mutex) {
      const { handle, key } = this.#mutex;
      try {
        if (!this.#kernel.symbols.ReleaseMutex(handle)) this.#win(key, 'Release original worktree publication mutex');
      } catch (error) { failure ??= error; }
      try { this.#closeHandle(handle, key); }
      catch (error) { failure ??= error; }
    }
    if (this.#reservationSecurity !== undefined) this.#kernel.symbols.LocalFree(this.#reservationSecurity);
    for (const address of this.#projectedSecurity) {
      if (!this.#security!.symbols.DestroyPrivateObjectSecurity(address)) {
        try { this.#win('projected directory', 'Release NTFS security descriptor'); }
        catch (error) { failure ??= error; }
      }
    }
    this.#security?.close();
    this.#native.close();
    this.#kernel.close();
    if (failure) throw failure;
  }
}
