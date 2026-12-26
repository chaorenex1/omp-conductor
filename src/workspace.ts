import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { closeSync, existsSync, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import type { BaseEntry, Baseline } from './baseline.ts';
import { digest, directoryIdentity } from './baseline-git.ts';
import { safeControl } from './baseline-files.ts';
import { processIdentity } from './process-identity.ts';

const protocol = 5;
const maxFrame = 128 * 1024 * 1024;
const envelopeSize = 17;
const maxInspectPaths = 256;
const controlTimeout = 30_000;
const exe = join(import.meta.dir, '..', 'native', 'workspace', 'build', 'omp-workspace.exe');
const Command = {
  hello: 1, open: 2, status: 3, checkpoint: 4, snapshot: 5, close: 6, capture: 7, inspect: 8,
  switchView: 9, snapshotStatus: 10, inspectSnapshot: 11,
} as const;
const faultOperations = ['read', 'write', 'flush', 'delete'] as const;

type MountedRoot = { cwd: string; rootIdentity: string };
type MountRegistration = { instance: string; onSpawn: (process: { pid: number; identity: string }) => void };
export type WorkspaceTail = { id: string; seq: number; generation: number; dirty: boolean; fingerprint: string };
export type WorkspaceEntry = BaseEntry & { fileId: string; revision: string; baseFileId?: string };
export type WorkspaceCheckpoint = {
  id: string;
  seq: number;
  changes: WorkspaceEntry[];
  revisions: { path: string; revision: string }[];
};
export type WorkspaceFileObservation = Pick<WorkspaceEntry, 'fileId' | 'revision' | 'size' | 'mode'> & { basename?: string };
export type WorkspaceIoFault = {
  seq: number;
  operation: (typeof faultOperations)[number];
  status: number;
  fileId: string;
  offset: string;
  length: number;
};
export type WorkspaceStatus = {
  instance: string;
  epoch: number;
  pid: number;
  backend: 'winfsp';
  mountRoot: string;
  rootIdentity: string;
  views: Record<string, MountedRoot & { generation: number; seq: number; writableHandles: number; ioFault?: WorkspaceIoFault }>;
};
export interface Workspace {
  openView(groupId: string, generation: number, restore?: string, discardUnconfirmed?: boolean): Promise<MountedRoot>;
  status(): Promise<WorkspaceStatus>;
  inspect(groupId: string, paths: readonly string[]): Promise<(WorkspaceFileObservation | null)[]>;
  checkpoint(groupId: string): Promise<WorkspaceCheckpoint>;
  capture(groupId: string): Promise<WorkspaceCheckpoint>;
  snapshot(id: string, changes: readonly BaseEntry[]): Promise<string>;
  snapshotRoot?(id: string, changes: readonly BaseEntry[]): Promise<MountedRoot>;
  snapshotStatus?(id: string): Promise<MountedRoot>;
  inspectSnapshot?(id: string, paths: readonly string[]): Promise<(WorkspaceFileObservation | null)[]>;
  switchView?(groupId: string, generation: number, expectedSeq: number,
    changes: readonly (BaseEntry & { fileId?: string })[]): Promise<WorkspaceCheckpoint>;
  notifyPublished?(): Promise<void>;
  close(): Promise<void>;
}

export class WorkspaceError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

function developmentProvider() {
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    throw new WorkspaceError('WORKSPACE_PLATFORM', 'P0 shared workspaces require Windows x64 with WinFsp 2.x. No other backend is enabled.');
  }
  if (!existsSync(exe)) {
    throw new WorkspaceError('WORKSPACE_PROVIDER_MISSING', 'Build the P0 provider with native\\workspace\\build.cmd before enabling shared workspaces.');
  }
  return exe;
}

/** Read-only prerequisite check; does not launch a mounted workspace or open project data. */
export async function assertWorkspaceAvailable(): Promise<void> {
  const provider = Bun.spawn([developmentProvider(), '--probe'], {
    stdout: 'pipe', stderr: 'pipe', windowsHide: true, signal: AbortSignal.timeout(5000),
  });
  const [exit, stdout, stderr] = await Promise.all([provider.exited, new Response(provider.stdout).text(), new Response(provider.stderr).text()]);
  if (exit !== 0) {
    const error = /^([A-Z_]+): (.+)/.exec(stderr.trim());
    throw new WorkspaceError(error?.[1] ?? 'WORKSPACE_PROVIDER_UNAVAILABLE',
      error?.[2] ?? `Workspace provider could not start (exit ${exit}); rebuild it and check installed WinFsp Core.`);
  }
  const probe = /^OMP-WORKSPACE (\d+) winfsp [1-9]\d*$/.exec(stdout.trim());
  if (Number(probe?.[1]) !== protocol) {
    throw new WorkspaceError('WORKSPACE_PROTOCOL', 'The workspace provider has an incompatible protocol; rebuild it.');
  }
}

function unsigned(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`Invalid workspace ${name}.`);
  return value;
}

class Writer {
  private buffer = Buffer.allocUnsafe(256);
  private offset = 4;
  private take(bytes: number) {
    const offset = this.offset;
    const end = offset + bytes;
    if (end > maxFrame + 4) throw new WorkspaceError('WORKSPACE_RESOURCE', 'Workspace request exceeds the control frame budget.');
    if (end > this.buffer.length) {
      const grown = Buffer.allocUnsafe(Math.min(maxFrame + 4, Math.max(end, this.buffer.length * 2)));
      this.buffer.copy(grown, 4, 4, offset);
      this.buffer = grown;
    }
    this.offset = end;
    return offset;
  }
  byte(value: number) { const at = this.take(1); this.buffer.writeUInt8(value, at); }
  word(value: number) { const at = this.take(4); this.buffer.writeUInt32LE(value, at); }
  long(value: number | string) {
    const big = typeof value === 'string' ? BigInt(value) : BigInt(unsigned(value, 'integer'));
    const at = this.take(8);
    this.buffer.writeBigUInt64LE(big, at);
  }
  text(value: string) {
    if (value.includes('\0')) throw new WorkspaceError('INVALID_PATH', 'Workspace control text cannot contain NUL.');
    const bytes = Buffer.byteLength(value);
    this.word(bytes);
    const at = this.take(bytes);
    this.buffer.write(value, at, bytes, 'utf8');
  }
  entries(entries: readonly BaseEntry[], includeRevisions = true) {
    this.word(entries.length);
    for (const entry of entries) {
      const metadata = entry as Partial<WorkspaceEntry>;
      this.text(entry.path);
      this.text(entry.object ?? '');
      this.long(entry.size);
      this.word(entry.mode);
      this.long(metadata.fileId ?? 0);
      this.long(includeRevisions ? metadata.revision ?? 0 : 0);
    }
  }
  frame() {
    this.buffer.writeUInt32LE(this.offset - 4, 0);
    return this.buffer.subarray(0, this.offset);
  }
}

class Reader {
  private offset = 0;
  constructor(private readonly buffer: Buffer) {}
  private take(bytes: number) {
    const at = this.offset;
    if (bytes > this.buffer.length - at) throw new Error('Incomplete workspace control response.');
    this.offset += bytes;
    return at;
  }
  byte() { return this.buffer.readUInt8(this.take(1)); }
  word() { return this.buffer.readUInt32LE(this.take(4)); }
  long() { return this.buffer.readBigUInt64LE(this.take(8)); }
  integer() { return unsigned(Number(this.long()), 'response integer'); }
  text() { const bytes = this.word(); const at = this.take(bytes); return this.buffer.toString('utf8', at, at + bytes); }
  root(): MountedRoot { return { cwd: this.text(), rootIdentity: this.text() }; }
  entries(): WorkspaceEntry[] {
    const length = this.word();
    if (length > (this.buffer.length - this.offset) / 44) throw new Error('Invalid response manifest count.');
    const entries: WorkspaceEntry[] = [];
    for (let i = 0; i < length; ++i) {
      const entry: WorkspaceEntry = {
        path: this.text(), object: this.text() || null, size: this.integer(), mode: this.word(),
        fileId: this.long().toString(), revision: this.long().toString(),
      };
      const base = this.long();
      if (base) entry.baseFileId = base.toString();
      entries.push(entry);
    }
    return entries;
  }
  revisions(): WorkspaceCheckpoint['revisions'] {
    const length = this.word();
    if (length > (this.buffer.length - this.offset) / 12) throw new Error('Invalid workspace path revision count.');
    const rows: WorkspaceCheckpoint['revisions'] = [];
    for (let i = 0; i < length; i++) rows.push({ path: this.text(), revision: this.long().toString() });
    return rows;
  }
  fault(): WorkspaceIoFault | undefined {
    const seq = this.integer();
    if (!seq) return;
    const operation = faultOperations[this.byte() - 1];
    if (!operation) throw new Error('Invalid workspace I/O fault operation.');
    return { seq, operation, status: this.word(), fileId: this.long().toString(), offset: this.long().toString(), length: this.word() };
  }
  done() { if (this.offset !== this.buffer.length) throw new Error('Trailing data in workspace control response.'); }
}

class PipeReader {
  private readonly header = Buffer.allocUnsafe(4);
  private received = 0;
  private packet?: Buffer;
  private waiting?: { resolve: (reader: Reader) => void; reject: (error: Error) => void };
  private failure?: Error;

  constructor(source: Readable) {
    source.on('data', (chunk: Buffer) => this.consume(chunk));
    source.once('error', (error: Error) => this.fail(error));
    source.once('close', () => this.fail(new Error('Workspace provider closed its private control stream.')));
  }

  frame(): Promise<Reader> {
    if (this.failure) return Promise.reject(this.failure);
    const result = Promise.withResolvers<Reader>();
    this.waiting = result;
    return result.promise;
  }

  fail(error: Error) {
    this.failure ??= error;
    this.waiting?.reject(this.failure);
    this.waiting = undefined;
    this.packet = undefined;
  }

  private consume(chunk: Buffer) {
    for (let at = 0; at < chunk.length;) {
      if (this.failure) return;
      if (!this.waiting) {
        this.fail(new Error('Workspace provider sent an unsolicited control response.'));
        return;
      }
      const target = this.packet ?? this.header;
      const count = Math.min(target.length - this.received, chunk.length - at);
      chunk.copy(target, this.received, at, at + count);
      this.received += count;
      at += count;
      if (this.received !== target.length) return;
      this.received = 0;
      if (!this.packet) {
        const bytes = this.header.readUInt32LE();
        if (bytes < envelopeSize || bytes > maxFrame) {
          this.fail(new Error('Invalid workspace control response length.'));
          return;
        }
        this.packet = Buffer.allocUnsafe(bytes);
      } else {
        this.waiting.resolve(new Reader(this.packet));
        this.waiting = undefined;
        this.packet = undefined;
      }
    }
  }
}

class Control implements Workspace {
  private readonly reader: PipeReader;
  private readonly exited: Promise<number | null>;
  private diagnostic = '';
  private pending = Promise.resolve();
  private sequence = 0;
  private closed = false;
  private lost?: WorkspaceError;
  private closing?: Promise<void>;
  private opens = new Map<string, Promise<MountedRoot>>();
  private initial?: WorkspaceStatus;

  constructor(private readonly provider: ChildProcessWithoutNullStreams, private readonly epoch: number, private readonly instance: string) {
    this.reader = new PipeReader(provider.stdout);
    const exit = Promise.withResolvers<number | null>();
    this.exited = exit.promise;
    provider.once('exit', exit.resolve);
    provider.once('error', error => { this.reader.fail(error); exit.resolve(null); });
    provider.stdin.on('error', error => this.reader.fail(error));
    provider.stderr.setEncoding('utf8').on('data', text => { this.diagnostic = (this.diagnostic + text).slice(-4096); });
  }

  abort() {
    if (this.provider.exitCode === null && this.provider.signalCode === null && !this.provider.killed) this.provider.kill();
  }

  async stopFailedStart() {
    this.provider.stdin.end();
    this.abort();
    await this.exited;
  }

  private call<T>(command: number, payload: (request: Writer) => void, decode: (response: Reader) => T): Promise<T> {
    const result = this.pending.then(async () => {
      if (this.lost) throw this.lost;
      if (this.closed) throw new WorkspaceError('PROVIDER_LOST', 'Workspace provider is closed.');
      const request = new Writer();
      const id = this.sequence + 1;
      request.word(protocol);
      request.word(id);
      request.long(this.epoch);
      request.byte(command);
      payload(request);
      const frame = request.frame();
      this.sequence = id;
      const deadline = Promise.withResolvers<never>();
      const timeout = setTimeout(() => deadline.reject(new Error('Workspace provider did not answer in time.')), controlTimeout);
      try {
        const transmission = (async () => {
          const reply = this.reader.frame();
          this.provider.stdin.write(frame);
          const response = await reply;
          if (response.word() !== protocol || response.word() !== id || response.integer() !== this.epoch) {
            throw new Error('Workspace control response protocol, sequence or epoch does not match.');
          }
          const status = response.byte();
          if (status === 1) {
            const error = new WorkspaceError(response.text(), response.text());
            response.done();
            throw error;
          }
          if (status !== 0) throw new Error('Invalid workspace control response status.');
          const value = decode(response);
          response.done();
          return value;
        })();
        return await Promise.race([transmission, deadline.promise]);
      } catch (error) {
        if (error instanceof WorkspaceError && !['PROVIDER_LOST', 'WORKSPACE_PROTOCOL'].includes(error.code)) throw error;
        this.abort();
        const diagnostic = this.diagnostic.trim();
        this.lost = error instanceof WorkspaceError ? error : new WorkspaceError('PROVIDER_LOST',
          `Workspace provider control failed: ${error instanceof Error ? error.message : String(error)}${diagnostic ? ` (${diagnostic})` : ''}`);
        throw this.lost;
      } finally { clearTimeout(timeout); }
    });
    this.pending = result.then(() => {}, () => {});
    return result;
  }

  async start(key: string, baseline: Baseline) {
    this.initial = await this.call(Command.hello, w => {
      w.text(key); w.text(this.instance); w.text(baseline.root); w.text(baseline.tree); w.entries(baseline.entries);
    }, r => this.decodeStatus(r));
  }

  private decodeStatus(response: Reader): WorkspaceStatus {
    const instance = response.text();
    const backend = response.text();
    const root = response.root();
    if (instance !== this.instance || backend !== 'winfsp' || !/^[A-Z]:\\$/i.test(root.cwd) ||
      !root.rootIdentity.startsWith(`${instance}:`) || (this.initial && this.initial.rootIdentity !== root.rootIdentity)) {
      throw new Error('Workspace handshake did not identify the expected WinFsp mount.');
    }
    const views: WorkspaceStatus['views'] = Object.create(null);
    const count = response.word();
    for (let i = 0; i < count; ++i) {
      const group = response.text();
      const branch = this.decodeRoot(response, root.cwd);
      if (Object.hasOwn(views, group)) throw new Error('Duplicate group in workspace status.');
      const generation = response.integer();
      const seq = response.integer();
      const writableHandles = response.integer();
      const ioFault = response.fault();
      views[group] = { ...branch, generation, seq, writableHandles, ...(ioFault && { ioFault }) };
    }
    const pid = this.provider.pid;
    if (!pid) throw new Error('Workspace provider has no process identity.');
    return { instance, epoch: this.epoch, pid, backend, mountRoot: root.cwd, rootIdentity: root.rootIdentity, views };
  }

  private decodeRoot(response: Reader, mount: string): MountedRoot {
    const root = response.root();
    if (!root.cwd.startsWith(mount) || !/^view-[0-9a-f]{32}$/.test(root.cwd.slice(mount.length)) ||
      !root.rootIdentity.startsWith(`${this.instance}:`)) throw new Error('Workspace root does not belong to its WinFsp mount.');
    return root;
  }

  openView(groupId: string, generation: number, restore = '', discardUnconfirmed = false) {
    const key = JSON.stringify([groupId, generation, restore, discardUnconfirmed]);
    const existing = this.opens.get(key);
    if (existing) return existing;
    const opening = this.call(Command.open, w => {
      w.text(groupId); w.long(generation); w.text(restore); w.byte(Number(discardUnconfirmed));
    }, r => this.decodeRoot(r, this.initial!.mountRoot));
    this.opens.set(key, opening);
    const settled = () => { this.opens.delete(key); };
    void opening.then(settled, settled);
    return opening;
  }

  status() { return this.call(Command.status, () => {}, r => this.decodeStatus(r)); }

  inspect(groupId: string, paths: readonly string[]) { return this.readObservations(Command.inspect, groupId, paths); }
  inspectSnapshot(id: string, paths: readonly string[]) { return this.readObservations(Command.inspectSnapshot, id, paths); }

  private readObservations(command: number, id: string, paths: readonly string[]) {
    return this.call(command, w => {
      if (paths.length > maxInspectPaths) throw new WorkspaceError('WORKSPACE_RESOURCE', 'Too many paths requested for workspace metadata inspection.');
      w.text(id);
      w.word(paths.length);
      for (const path of paths) w.text(path);
    }, r => {
      if (r.word() !== paths.length) throw new Error('Workspace response metadata count does not match the request.');
      const rows: (WorkspaceFileObservation | null)[] = [];
      for (let i = 0; i < paths.length; i++) {
        const present = r.byte();
        if (present === 0) rows.push(null);
        else if (present === 1) rows.push({
          fileId: r.long().toString(), revision: r.long().toString(), size: r.integer(), mode: r.word(), basename: r.text(),
        });
        else throw new Error('Invalid workspace file metadata status.');
      }
      return rows;
    });
  }

  private readCheckpoint(command: number, payload: (w: Writer) => void) {
    return this.call(command, payload, r => ({
      id: r.text(), seq: r.integer(), changes: r.entries(), revisions: r.revisions(),
    }));
  }
  checkpoint(groupId: string) { return this.readCheckpoint(Command.checkpoint, w => w.text(groupId)); }
  capture(groupId: string) { return this.readCheckpoint(Command.capture, w => w.text(groupId)); }

  switchView(groupId: string, generation: number, expectedSeq: number, changes: readonly (BaseEntry & { fileId?: string })[]) {
    return this.readCheckpoint(Command.switchView, w => {
      w.text(groupId); w.long(generation); w.long(expectedSeq); w.entries(changes, false);
    });
  }

  snapshotRoot(id: string, changes: readonly BaseEntry[]) {
    return this.call(Command.snapshot, w => { w.text(id); w.entries(changes); }, r => this.decodeRoot(r, this.initial!.mountRoot));
  }

  async snapshot(id: string, changes: readonly BaseEntry[]) { return (await this.snapshotRoot(id, changes)).cwd; }

  snapshotStatus(id: string) {
    return this.call(Command.snapshotStatus, w => w.text(id), r => this.decodeRoot(r, this.initial!.mountRoot));
  }

  close(): Promise<void> {
    this.closing ??= this.call(Command.close, () => {}, () => {
      this.closed = true;
      this.provider.stdin.end();
    }).then(async () => {
      const exit = await this.exited;
      if (exit !== 0) throw new WorkspaceError('PROVIDER_LOST', `Workspace provider did not close normally (exit ${exit}).`);
    }).catch(error => {
      if (!this.closed) this.closing = undefined;
      throw error;
    });
    return this.closing;
  }
}

/** Mount a single native volume for this project and execution epoch. */
export async function mountWorkspace(baseline: Baseline, epoch: number, registration?: MountRegistration): Promise<Workspace> {
  const providerExe = developmentProvider();
  if (!unsigned(epoch, 'run epoch')) throw new RangeError('Workspace run epoch must be positive.');
  if (directoryIdentity(baseline.root) !== baseline.rootIdentity) {
    throw new WorkspaceError('WORKSPACE_ROOT', 'The real project directory identity changed after baseline capture.');
  }
  const key = crypto.randomUUID();
  const instance = registration?.instance ?? crypto.randomUUID();
  const provider = spawn(providerExe, [], {
    env: { SystemRoot: process.env.SystemRoot, OMP_WORKSPACE_PIPE_KEY: key },
    stdio: 'pipe', windowsHide: true,
  });
  const control = new Control(provider, epoch, instance);
  try {
    if (registration) {
      const pid = provider.pid;
      if (!pid) throw new WorkspaceError('PROVIDER_LOST', 'Workspace provider did not start.');
      // The native process cannot mount until it receives hello. Secure its exact
      // identity in the control DB first, closing the launch-to-journal gap.
      registration.onSpawn({ pid, identity: processIdentity(pid) });
    }
    await control.start(key, baseline);
    if (directoryIdentity(baseline.root) !== baseline.rootIdentity) {
      throw new WorkspaceError('WORKSPACE_ROOT', 'The real project directory identity changed during mount.');
    }
    return control;
  } catch (error) {
    await control.stopFailedStart();
    throw error;
  }
}

/** Read only the native journal for a known group; never search or delete mount paths. */
export function stoppedWorkspaceTail(root: string, baselineId: string, groupId: string): WorkspaceTail | null {
  const directory = join(safeControl(root, false), 'checkpoints');
  const folder = lstatSync(directory, { throwIfNoEntry: false });
  if (!folder) return null;
  if (!folder.isDirectory()) throw new WorkspaceError('WORKSPACE_ROOT', 'The checkpoint directory is not a regular directory.');
  const path = join(directory, `${digest(`${baselineId}\0${groupId}`)}.tail`);
  const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!info) return null;
  // OMPT01, generation, sequence, length-prefixed checkpoint ID, dirty flag, SHA-256 hex.
  if (!info.isFile() || (info.size !== 95n && info.size !== 159n)) {
    throw new WorkspaceError('AUDIT_UNKNOWN', `Invalid native tail for ${groupId}.`);
  }
  const fd = openSync(path, 'r');
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size) {
      throw new WorkspaceError('AUDIT_UNKNOWN', `Native tail identity changed for ${groupId}.`);
    }
    const bytes = Buffer.allocUnsafe(Number(info.size));
    if (readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) throw new WorkspaceError('AUDIT_UNKNOWN', `Incomplete native tail for ${groupId}.`);
    const end = bytes.length - 64;
    const fingerprint = bytes.toString('ascii', end);
    const generation = Number(bytes.readBigUInt64LE(6));
    const seq = Number(bytes.readBigUInt64LE(14));
    const id = bytes.toString('ascii', 30, end - 1);
    const dirty = bytes[end - 1];
    if (fingerprint !== digest(bytes.subarray(0, end)) || bytes.toString('ascii', 0, 6) !== 'OMPT01'
      || !Number.isSafeInteger(generation) || generation < 1 || !Number.isSafeInteger(seq) || (seq && !id)
      || bytes.readBigUInt64LE(22) !== BigInt(id.length) || (id && !/^[0-9a-f]{64}$/.test(id))
      || (dirty !== 0 && dirty !== 1)) throw new WorkspaceError('AUDIT_UNKNOWN', `Damaged native tail for ${groupId}.`);
    return { id, seq, generation, dirty: dirty === 1, fingerprint };
  } finally { closeSync(fd); }
}
