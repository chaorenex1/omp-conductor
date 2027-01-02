import { spawn } from 'node:child_process';
import { addAbortListener } from 'node:events';
import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { backend as workspaceBackend, driver, matchesWorkspaceProbe, protocol, providerPath, WorkspaceError } from '../../bin/workspace-component.mjs';
export { workspaceBackend, WorkspaceError };
import type { Readable, Writable } from 'node:stream';
import { launchWindowsWorkspace } from './windows-launch.ts';
import type { BaseEntry, Baseline } from '../baseline/baseline.ts';
import { digest, directoryIdentity } from '../baseline/baseline-git.ts';
import { safeControl } from '../baseline/baseline-files.ts';
import type { GitDeltaGrant } from '../storage/git-protection.ts';
import { processIdentity } from '../storage/process-identity.ts';

const maxFrame = 128 * 1024 * 1024;
const envelopeSize = 17;
const maxInspectPaths = 256;
const controlTimeout = 30_000;
const windowsHelloTimeout = 150_000;
const Command = {
  hello: 1, open: 2, status: 3, checkpoint: 4, snapshot: 5, close: 6, capture: 7, inspect: 8,
  switchView: 9, snapshotStatus: 10, inspectSnapshot: 11, stats: 12, restoreBaseIds: 13, releaseRestore: 14, watchHandles: 15,
  protectPaths: 16,
} as const;
const faultOperations = ['read', 'write', 'flush', 'delete'] as const;
const restoreToken = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const digestId = /^[a-f0-9]{64}$/;
const statsFields = [
  'cleanBudgetBytes', 'cleanBytes', 'cleanPeakBytes', 'wholeBytes', 'rangeBytes',
  'cleanHits', 'cleanMisses', 'cleanEvictions', 'directReads', 'indexBytes', 'indexPeakBytes',
  'objectHandles', 'objectHandlesPeak', 'viewHandles', 'viewHandlesPeak', 'sqliteBytes', 'sqlitePeakBytes', 'vnodeHandles', 'vnodeHandlesPeak',
  'validatedObjectBytes', 'validatedObjects', 'mappingAttestationNs', 'sharedObjectWaits', 'retainedObjectLoads',
  'privateResidentBudgetBytes', 'privateResidentBytes', 'privateResidentPeakBytes', 'privateBufferBudgetBytes', 'privateBufferBytes',
  'privateBufferPeakBytes', 'privateRangeBytes', 'privateRangePeakBytes', 'nonEvictableBytes', 'nonEvictablePeakBytes',
  'gitProcessLaunches', 'gitProcessRestarts', 'gitRequests', 'gitResponses', 'gitReadBytes',
  'gitHotHits', 'gitHotHitBytes', 'gitHotMisses', 'gitHotEvictions', 'gitSharedWaits', 'gitWindowHits',
  'gitHotBytes', 'gitHotPeakBytes', 'gitReaderBytes', 'gitReaderPeakBytes',
  'directoryScanVisits', 'directoryCollectVisits', 'directoryDiffVisits', 'directoryNamespaceVisits', 'directoryMoveVisits',
  'directoryCollisionVisits', 'directoryCarryVisits', 'directoryNodesBuilt', 'directoryNodeBytes',
  'temporaryFileBytes', 'temporaryFileHighWaterBytes', 'temporaryUsedBytes', 'temporaryFreeBytes', 'temporaryPendingBytes',
  'temporaryPendingPeakBytes', 'temporaryPendingExtents', 'temporaryLiveExtents', 'temporaryFreeExtents',
  'temporaryMetadataBytes', 'temporaryMetadataPeakBytes', 'temporaryReadBytes', 'temporaryVerificationReadBytes', 'temporaryWriteBytes',
  'temporaryReusedBytes',
  'privatePayloadBytes', 'privatePayloadPeakBytes', 'dedupUniqueBodies', 'dedupUniquePeakBodies',
  'dedupIndexEntries', 'dedupIndexPeakEntries', 'dedupIndexBytes', 'dedupIndexPeakBytes',
  'dedupPending', 'dedupPendingPeak', 'dedupInFlight', 'dedupInFlightPeak',
  'dedupHits', 'dedupHashBytes', 'dedupCompareBytes', 'dedupCompareNs',
] as const;
const directoryPasses = ['scan', 'collect', 'diff', 'namespace', 'move', 'collision', 'carry'] as const;
const budgetClasses = ['clean', 'privatePayload', 'reclaimable', 'io'] as const;
const budgetPoints = ['current', 'peak', 'usedPeak', 'reservedPeak', 'pinnedPeak'] as const;
const budgetFields = ['limitBytes', 'ioHeadroomBytes', 'completionLimitBytes',
  'queuedRequests', 'peakQueuedRequests', 'waitedRequests', 'cancelledRequests', 'admittedRequests'] as const;

/** Host-side transport loss, not a native rejection or contradictory response. */
export class WorkspaceTransportError extends WorkspaceError {
  constructor(message: string) { super('PROVIDER_LOST', message); }
}

type MountedRoot = { cwd: string; rootIdentity: string };
type OpenedRoot = MountedRoot & { proof?: WorkspaceMappingProof };
type MountRegistration = { instance: string; teamId?: string; gitDeltaGrant?: GitDeltaGrant;
  signal?: AbortSignal; onSpawn: (process: { pid: number; identity: string }) => void };
export type WorkspaceWritersReleased = { groupId: string; generation: number };
export type WorkspaceTail = { id: string; seq: number; generation: number; dirty: boolean; fingerprint: string };
export type WorkspaceEntry = BaseEntry & { fileId: string; revision: string; baseFileId?: string };
type SwitchEntries = readonly (BaseEntry & { fileId?: string })[];
export type WorkspaceEntryFile = { path: string; bytes: number };
export function isWorkspaceEntryFile(entries: SwitchEntries | WorkspaceEntryFile): entries is WorkspaceEntryFile {
  return !Array.isArray(entries);
}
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
export type WorkspaceRestoreRelease = {
  instance: string;
  epoch: number;
  mountRoot: string;
  mountIdentity: string;
  group: string;
  generation: number;
  seq: number;
  checkpointId: string;
  token: string;
  rootIdentity: string;
};
export type WorkspaceMappingProof = WorkspaceRestoreRelease & { mapping: string; allocations: string };
type MappingBinding = Omit<WorkspaceRestoreRelease, 'checkpointId' | 'token'>;
type RestoreReservation = { token: string; released?: { seq: number; checkpointId: string } };
export type WorkspaceStatus = {
  instance: string;
  epoch: number;
  pid: number;
  backend: 'winfsp' | 'fuse3' | 'macfuse';
  mountRoot: string;
  rootIdentity: string;
  views: Record<string, OpenedRoot & {
    generation: number; seq: number; writableHandles: number; ioFault?: WorkspaceIoFault; readRefusals?: number;
    reservation?: RestoreReservation;
    checkpoint: { seq: number; checkpointId: string; dirty: boolean; uncertain: boolean };
  }>;
};
type BudgetUsage = { usedBytes: number; reservedBytes: number; pinnedBytes: number };
type BudgetPoint = BudgetUsage & {
  /** A subset of I/O usage, not additional bytes. */
  completionBytes: number;
  sequence: number;
  byClass: Record<(typeof budgetClasses)[number], BudgetUsage>;
};
type WorkspaceBudget = Record<(typeof budgetFields)[number], number> & Record<(typeof budgetPoints)[number], BudgetPoint>;

/**
 * Owner-process accounting; cumulative counters and peaks run from provider startup.
 * Each budget point is a synchronized observation. `peak` maximizes used + reserved;
 * use its category breakdown, not a sum of independent high waters. Pinned bytes are
 * already included in used bytes. Cache payload, buffer and index detail may be
 * subsets of other metrics and must not be added to the budget.
 * Pool reads and verification reads report their separate actual transfers (including
 * partial reads); reused bytes count successfully staged payload in recycled ranges.
 * File length and observed on-disk allocation are distinct; unavailable physical
 * allocation and backing medium are null.
 * Private payload counts actual backing allocation once, including allocations
 * pinned by old readers and preimages. It excludes metadata, holes and free pool
 * space. Resident and live pool bytes reconcile with it only when settled.
 * Deduplication counts registered logical bodies separately from weak index
 * entries and metadata (included in nonEvictableBytes). Pending files and active
 * seal attempts may overlap. Hash and comparison bytes are actual body bytes
 * read, comparison counts both sides, and comparison ns sums elapsed monotonic
 * time, including unequal candidates. Independent peaks are not additive.
 */
export type WorkspaceStats = Record<(typeof statsFields)[number], number> & {
  /** Exact decimal logical lengths (holes included); sparse files can exceed JS safe integers. */
  dedupUniqueBytes: string;
  dedupUniquePeakBytes: string;
  /** Cumulative logical lengths of successful adoptions, not current savings. */
  dedupMatchedBytes: string;
  temporaryAllocatedBytes: number | null;
  temporaryAllocatedHighWaterBytes: number | null;
  /** Live and peak logical bytes in Git replay scratch files, not RAM or measured disk allocation. */
  gitWindowFileBytes: number;
  gitWindowFilePeakBytes: number;
  temporaryMemoryBacked: boolean | null;
  directoryVisitSamples: Record<(typeof directoryPasses)[number], { sequence: number; path: string }>;
  budget: WorkspaceBudget;
};
export interface Workspace {
  openView(groupId: string, generation: number, restore?: string, discardUnconfirmed?: boolean, token?: string,
    protectedPaths?: readonly string[], moveOrigins?: SwitchEntries): Promise<OpenedRoot>;
  /** Coordinator/owner only; optional images must be from this branch's current saved head. */
  protectPaths?(groupId: string, generation: number, rootIdentity: string, paths: readonly string[],
    savedImages?: SwitchEntries): Promise<void>;
  /** A relay caller can bound its wait without interrupting native provider work. */
  status(signal?: AbortSignal): Promise<WorkspaceStatus>;
  stats?(): Promise<WorkspaceStats>;
  inspect(groupId: string, paths: readonly string[]): Promise<(WorkspaceFileObservation | null)[]>;
  checkpoint(groupId: string, paths?: readonly string[]): Promise<WorkspaceCheckpoint>;
  capture(groupId: string, paths?: readonly string[]): Promise<WorkspaceCheckpoint>;
  onWritersReleased?(listener: (event: WorkspaceWritersReleased) => void): () => void;
  /** Owner pipe only. A busy close arms one wakeup when all mounted handles drain. */
  onHandlesReleased?(listener: () => void): () => void;
  watchHandles?(): Promise<string>;
  snapshot(id: string, changes: readonly BaseEntry[]): Promise<string>;
  snapshotRoot?(id: string, changes: readonly BaseEntry[]): Promise<MountedRoot>;
  snapshotStatus?(id: string): Promise<MountedRoot>;
  inspectSnapshot?(id: string, paths: readonly string[]): Promise<(WorkspaceFileObservation | null)[]>;
  switchView?(groupId: string, generation: number, expectedSeq: number,
    changes: SwitchEntries | WorkspaceEntryFile, token?: string, protectedPaths?: readonly string[]): Promise<WorkspaceCheckpoint>;
  installRestoreView?(groupId: string, generation: number, expectedSeq: number,
    changes: SwitchEntries | WorkspaceEntryFile, token: string): Promise<WorkspaceMappingProof | undefined>;
  restoreBaseIds?(proof: WorkspaceMappingProof, paths: readonly string[]): Promise<(string | null)[]>;
  releaseRestoreView?(binding: WorkspaceRestoreRelease): Promise<void>;
  notifyPublished?(): Promise<void>;
  close(): Promise<void>;
}

/** Probe a disposable mount and catalog without opening project data or requesting Windows mount consent. */
export async function assertWorkspaceAvailable(): Promise<void> {
  const provider = Bun.spawn([providerPath(), '--probe'], {
    stdout: 'pipe', stderr: 'pipe', windowsHide: true, signal: AbortSignal.timeout(5000),
  });
  const [exit, stdout, stderr] = await Promise.all([provider.exited, new Response(provider.stdout).text(), new Response(provider.stderr).text()]);
  if (exit !== 0) {
    const error = /^([A-Z_]+): (.+)/.exec(stderr.trim());
    throw new WorkspaceError(error?.[1] ?? 'WORKSPACE_PROVIDER_UNAVAILABLE',
      error?.[2] ?? `Workspace provider could not start (exit ${exit}); check ${driver}. ${stderr.trim().slice(0, 500)}`);
  }
  if (!matchesWorkspaceProbe(stdout)) {
    throw new WorkspaceError('WORKSPACE_PROTOCOL',
      'Incompatible workspace provider protocol, backend, or capabilities; install the matching component.');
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
  paths(paths: readonly string[]) {
    this.word(paths.length);
    for (const path of paths) this.text(path);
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
  frame(trailer = 0) {
    const bytes = this.offset - 4 + trailer;
    if (bytes > maxFrame) throw new WorkspaceError('WORKSPACE_RESOURCE', 'Workspace request exceeds the control frame budget.');
    this.buffer.writeUInt32LE(bytes, 0);
    return this.buffer.subarray(0, this.offset);
  }
}

/** Encode the native switch payload on the worker, without cloning an overlay into the owner. */
export function encodeSwitchEntries(entries: SwitchEntries): Buffer {
  const writer = new Writer();
  writer.entries(entries, false);
  return writer.frame().subarray(4);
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
  text(limit = maxFrame) {
    const bytes = this.word();
    if (bytes > limit) throw new Error('Workspace response text exceeds its limit.');
    const at = this.take(bytes);
    return this.buffer.toString('utf8', at, at + bytes);
  }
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
  checkpoint(): WorkspaceCheckpoint {
    return { id: this.text(), seq: this.integer(), changes: this.entries(), revisions: this.revisions() };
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

  constructor(source: Readable, private readonly notify: (reader: Reader) => void) {
    source.on('data', (chunk: Buffer) => this.consume(chunk));
    source.once('error', (error: Error) => this.fail(new WorkspaceTransportError(error.message)));
    source.once('close', () => this.fail(new WorkspaceTransportError('Workspace provider closed its private control stream.')));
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
      const target = this.packet ?? this.header;
      const count = Math.min(target.length - this.received, chunk.length - at);
      chunk.copy(target, this.received, at, at + count);
      this.received += count;
      at += count;
      if (this.received !== target.length) continue;
      this.received = 0;
      if (!this.packet) {
        const bytes = this.header.readUInt32LE();
        if (bytes < envelopeSize || bytes > maxFrame) {
          this.fail(new Error('Invalid workspace control response length.'));
          return;
        }
        this.packet = Buffer.allocUnsafe(bytes);
      } else {
        const packet = this.packet;
        this.packet = undefined;
        if (packet.readUInt32LE(4) === 0) {
          try { this.notify(new Reader(packet)); }
          catch (error) { this.fail(error instanceof Error ? error : new Error(String(error))); }
        } else if (this.waiting) {
          const waiting = this.waiting;
          this.waiting = undefined;
          waiting.resolve(new Reader(packet));
        } else {
          this.fail(new Error('Workspace provider sent an unsolicited control response.'));
        }
      }
    }
  }
}

/** Decode the ABI stats body, without its transport envelope. */
export function decodeWorkspaceStatsPayload(payload: Buffer): WorkspaceStats {
  const reader = new Reader(payload);
  const stats = decodeStats(reader);
  reader.done();
  return stats;
}

function decodeStats(response: Reader): WorkspaceStats {
  const stats = {} as WorkspaceStats;
  for (const key of statsFields) stats[key] = response.integer();
  const logicalBytes = () => {
    const low = response.long();
    return ((response.long() << 64n) | low).toString();
  };
  stats.dedupUniqueBytes = logicalBytes();
  stats.dedupUniquePeakBytes = logicalBytes();
  stats.dedupMatchedBytes = logicalBytes();
  const physicalBytes = () => {
    const bytes = response.long();
    return bytes === 0xffff_ffff_ffff_ffffn ? null : unsigned(Number(bytes), 'temporary disk bytes');
  };
  stats.temporaryAllocatedBytes = physicalBytes();
  stats.temporaryAllocatedHighWaterBytes = physicalBytes();
  stats.gitWindowFileBytes = response.integer();
  stats.gitWindowFilePeakBytes = response.integer();
  const medium = response.byte();
  if (medium > 2) throw new Error('Invalid workspace temporary backing medium.');
  stats.temporaryMemoryBacked = medium === 0 ? null : medium === 2;
  stats.directoryVisitSamples = {} as WorkspaceStats['directoryVisitSamples'];
  for (const pass of directoryPasses) {
    stats.directoryVisitSamples[pass] = { sequence: response.integer(), path: response.text() };
  }
  const budget = {} as WorkspaceBudget;
  for (const key of budgetFields) budget[key] = response.integer();
  const readUsage = (): BudgetUsage => ({
    usedBytes: response.integer(), reservedBytes: response.integer(), pinnedBytes: response.integer(),
  });
  for (const key of budgetPoints) {
    const usage = readUsage();
    const completionBytes = response.integer();
    const sequence = response.integer();
    const byClass = {} as BudgetPoint['byClass'];
    for (const category of budgetClasses) byClass[category] = readUsage();
    budget[key] = { ...usage, completionBytes, sequence, byClass };
  }
  stats.budget = budget;
  return stats;
}

interface WorkspaceProcess {
  pid: number | undefined;
  stdin: Writable;
  stdout: Readable;
  stderr?: Readable;
  exited: Promise<number | null>;
  abort(): void;
}

function launchUnixWorkspace(executable: string, env: NodeJS.ProcessEnv): WorkspaceProcess {
  const child = spawn(executable, [], { env, stdio: 'pipe' });
  const exited = Promise.withResolvers<number | null>();
  child.once('exit', exited.resolve);
  child.once('error', error => {
    child.stdout.destroy(new WorkspaceTransportError(error.message));
    exited.resolve(null);
  });
  return {
    pid: child.pid, stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, exited: exited.promise,
    abort() {
      if (child.exitCode === null && child.signalCode === null && !child.killed) child.kill();
    },
  };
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
  private opens = new Map<string, Promise<OpenedRoot>>();
  private initial?: WorkspaceStatus;
  private readonly writerListeners = new Set<(event: WorkspaceWritersReleased) => void>();
  private readonly idleListeners = new Set<() => void>();

  constructor(private readonly provider: WorkspaceProcess, private readonly epoch: number,
    private readonly instance: string, private readonly teamId?: string) {
    this.reader = new PipeReader(provider.stdout, r => this.mountNotification(r));
    this.exited = provider.exited.then(code => {
      this.writerListeners.clear();
      this.idleListeners.clear();
      return code;
    });
    provider.stdin.on('error', error => this.reader.fail(new WorkspaceTransportError(error.message)));
    provider.stderr?.setEncoding('utf8').on('data', text => { this.diagnostic = (this.diagnostic + text).slice(-4096); });
  }

  abort() {
    this.provider.abort();
    return this.exited;
  }

  async stopFailedStart() {
    this.provider.stdin.end();
    this.abort();
    await this.exited;
  }

  private call<T>(command: number, payload: (request: Writer) => void, decode: (response: Reader) => T, trailer?: Buffer): Promise<T> {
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
      const frame = request.frame(trailer?.length);
      this.sequence = id;
      const deadline = Promise.withResolvers<never>();
      const windowsMount = process.platform === 'win32' && command === Command.hello;
      const timeout = setTimeout(() => {
        if (windowsMount) {
          deadline.reject(new WorkspaceTransportError(
            'Windows workspace did not finish mounting after elevation.'));
        } else {
          const action = Object.entries(Command).find(([, value]) => value === command)?.[0] ?? command;
          deadline.reject(new WorkspaceTransportError(`Workspace provider did not answer ${action} in time.`));
        }
      }, windowsMount ? windowsHelloTimeout : controlTimeout);
      try {
        const transmission = (async () => {
          const reply = this.reader.frame();
          this.provider.stdin.write(frame);
          if (trailer) this.provider.stdin.write(trailer);
          const response = await reply;
          if (response.word() !== protocol) {
            throw new WorkspaceError('WORKSPACE_PROTOCOL', 'Incompatible workspace provider protocol; install the matching component.');
          }
          if (response.word() !== id || response.integer() !== this.epoch) {
            throw new Error('Workspace control response sequence or epoch does not match.');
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
        const message = `Workspace provider control failed: ${error instanceof Error ? error.message : String(error)}${diagnostic ? ` (${diagnostic})` : ''}`;
        this.lost = error instanceof WorkspaceTransportError ? new WorkspaceTransportError(message) :
          error instanceof WorkspaceError ? error : new WorkspaceError('PROVIDER_LOST', message);
        throw this.lost;
      } finally { clearTimeout(timeout); }
    });
    this.pending = result.then(() => {}, () => {});
    return result;
  }

  async start(key: string, baseline: Baseline, gitDeltaGrant?: GitDeltaGrant) {
    this.initial = await this.call(Command.hello, w => {
      w.text(key); w.text(this.instance); w.text(baseline.root); w.text(baseline.tree); w.text(this.teamId ?? '');
      w.entries(baseline.entries);
      w.text(gitDeltaGrant?.pin ?? '');
      if (gitDeltaGrant) {
        w.text(gitDeltaGrant.commit);
        w.paths(gitDeltaGrant.blobs);
      }
    }, r => this.decodeStatus(r));
  }

  onWritersReleased(listener: (event: WorkspaceWritersReleased) => void) {
    this.writerListeners.add(listener);
    return () => { this.writerListeners.delete(listener); };
  }

  watchHandles() { return this.call(Command.watchHandles, () => {}, r => r.text(4096)); }

  onHandlesReleased(listener: () => void) {
    this.idleListeners.add(listener);
    return () => { this.idleListeners.delete(listener); };
  }

  private mountNotification(response: Reader) {
    if (response.word() !== protocol || response.word() !== 0 || response.integer() !== this.epoch || response.byte() !== 0)
      throw new Error('Workspace notification protocol or epoch does not match.');
    const kind = response.byte();
    if (kind === 2) {
      response.done();
      if (this.idleListeners.size) queueMicrotask(() => {
        for (const listener of this.idleListeners) listener();
      });
      return;
    }
    if (kind !== 1) throw new Error('Unknown workspace notification.');
    const groupId = response.text(1024);
    const generation = response.integer();
    response.done();
    if (!groupId || !generation) throw new Error('Workspace writer notification does not identify a mounted branch.');
    if (!this.writerListeners.size) return;
    const event = { groupId, generation };
    queueMicrotask(() => {
      for (const listener of this.writerListeners) listener(event);
    });
  }

  private decodeStatus(response: Reader): WorkspaceStatus {
    const instance = response.text();
    const backend = response.text();
    const root = response.root();
    const validMount = isAbsolute(root.cwd) && dirname(root.cwd) !== root.cwd && resolve(root.cwd) === root.cwd;
    if (instance !== this.instance || backend !== workspaceBackend || !validMount ||
      !root.rootIdentity.startsWith(`${instance}:`) || (this.initial &&
        (this.initial.rootIdentity !== root.rootIdentity || this.initial.mountRoot !== root.cwd))) {
      throw new Error('Workspace handshake did not identify the expected native mount.');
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
      const readRefusals = response.integer();
      const proof = this.decodeProof(response, () => {
        if (writableHandles || ioFault) throw new Error('Workspace status attested an unhealthy or writable view.');
        return { instance, epoch: this.epoch, mountRoot: root.cwd, mountIdentity: root.rootIdentity, group,
          rootIdentity: branch.rootIdentity, generation, seq };
      });
      const reservation = this.decodeReservation(response, seq);
      if (proof && (!reservation || reservation.token !== proof.token || reservation.released)) {
        throw new WorkspaceError('WORKSPACE_PROTOCOL', 'Current mapping proof does not match the held restore reservation.');
      }
      const checkpointSeq = response.integer();
      const checkpointId = response.text(64);
      const dirty = response.byte();
      const uncertain = response.byte();
      if (checkpointSeq > seq || (checkpointId ? !digestId.test(checkpointId) : checkpointSeq !== 0) || dirty > 1 || uncertain > 1)
        throw new WorkspaceError('WORKSPACE_PROTOCOL', 'Invalid mounted checkpoint status.');
      views[group] = { ...branch, generation, seq, writableHandles, ...(ioFault && { ioFault }),
        ...(readRefusals > 0 && { readRefusals }), ...(proof && { proof }), ...(reservation && { reservation }),
        checkpoint: { seq: checkpointSeq, checkpointId, dirty: dirty === 1, uncertain: uncertain === 1 } };
    }
    const pid = this.provider.pid;
    if (!pid) throw new Error('Workspace provider has no process identity.');
    return { instance, epoch: this.epoch, pid, backend, mountRoot: root.cwd, rootIdentity: root.rootIdentity, views };
  }

  private decodeRoot(response: Reader, mount: string): MountedRoot {
    const root = response.root();
    if (dirname(root.cwd) !== mount || !/^view-[0-9a-f]{32}$/.test(basename(root.cwd)) ||
      join(mount, basename(root.cwd)) !== root.cwd || !root.rootIdentity.startsWith(`${this.instance}:`))
      throw new Error('Workspace root does not belong to its native mount.');
    return root;
  }

  private decodeProof(response: Reader, binding: () => MappingBinding, expected?: { token: string; checkpointId?: string }) {
    try {
      const present = response.byte();
      if (!present) return;
      if (present !== 1) throw new Error('Invalid workspace mapping attestation status.');
      const context = binding();
      const token = response.text(36);
      const checkpointId = response.text(64);
      const mapping = response.text(64);
      const allocations = response.text(64);
      if (!restoreToken.test(token) || !digestId.test(checkpointId) || !digestId.test(mapping) || !digestId.test(allocations) ||
          (expected && (token !== expected.token || (expected.checkpointId && checkpointId !== expected.checkpointId)))) {
        throw new Error('Workspace mapping attestation does not match its restore intent.');
      }
      return { ...context, token, checkpointId, mapping, allocations };
    } catch (error) {
      throw new WorkspaceError('WORKSPACE_PROTOCOL', error instanceof Error ? error.message : String(error));
    }
  }

  private decodeReservation(response: Reader, seq: number): RestoreReservation | undefined {
    const token = response.text(36);
    if (!token) return;
    const released = response.byte();
    if (!restoreToken.test(token) || released > 1) {
      throw new WorkspaceError('WORKSPACE_PROTOCOL', 'Invalid workspace restore reservation.');
    }
    if (!released) return { token };
    const point = { seq: response.integer(), checkpointId: response.text(64) };
    if (point.seq > seq || !digestId.test(point.checkpointId)) {
      throw new WorkspaceError('WORKSPACE_PROTOCOL', 'Invalid workspace restore release point.');
    }
    return { token, released: point };
  }

  private decodeOpened(response: Reader, expected: {
    group: string; generation: number; token: string; checkpointId?: string; seq?: number;
  }): OpenedRoot {
    const mount = this.initial!;
    const branch = this.decodeRoot(response, mount.mountRoot);
    const proof = this.decodeProof(response, () => {
      const instance = response.text(36);
      const volume = response.root();
      const group = response.text(1024);
      const generation = response.integer();
      const seq = response.integer();
      if (instance !== mount.instance || volume.cwd !== mount.mountRoot || volume.rootIdentity !== mount.rootIdentity ||
          group !== expected.group || generation !== expected.generation || (expected.seq !== undefined && seq !== expected.seq)) {
        throw new Error('Workspace mapping attestation does not belong to the reserved mount or native sequence.');
      }
      return { instance, epoch: this.epoch, mountRoot: volume.cwd, mountIdentity: volume.rootIdentity,
        group, generation, seq, rootIdentity: branch.rootIdentity };
    }, expected);
    return proof ? { ...branch, proof } : branch;
  }

  openView(groupId: string, generation: number, restore = '', discardUnconfirmed = false, token = '',
    protectedPaths: readonly string[] = [], moveOrigins: SwitchEntries = []) {
    const key = protectedPaths.length || moveOrigins.length ? undefined : JSON.stringify([groupId, generation, restore, discardUnconfirmed, token]);
    const existing = key && this.opens.get(key);
    if (existing) return existing;
    const opening = this.call(Command.open, w => {
      if (token && !restoreToken.test(token)) throw new WorkspaceError('INVALID_PATH', 'Invalid workspace restore token.');
      w.text(groupId); w.long(generation); w.text(restore); w.byte(Number(discardUnconfirmed)); w.text(token);
      w.paths(protectedPaths);
      w.entries(moveOrigins, false);
    }, r => this.decodeOpened(r, { group: groupId, generation, token: discardUnconfirmed ? '' : token,
      checkpointId: restore, seq: restore ? undefined : 0 }));
    if (key === undefined) return opening;
    this.opens.set(key, opening);
    const settled = () => { this.opens.delete(key); };
    void opening.then(settled, settled);
    return opening;
  }

  protectPaths(groupId: string, generation: number, rootIdentity: string, paths: readonly string[], savedImages: SwitchEntries = []) {
    return this.call(Command.protectPaths, w => {
      w.text(groupId); w.long(generation); w.text(rootIdentity); w.paths(paths);
      w.entries(savedImages, false);
    }, () => {});
  }

  status() { return this.call(Command.status, () => {}, r => this.decodeStatus(r)); }

  stats() { return this.call(Command.stats, () => {}, decodeStats); }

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

  checkpoint(groupId: string, paths?: readonly string[]) { return this.readCheckpoint(Command.checkpoint, groupId, paths); }
  capture(groupId: string, paths?: readonly string[]) { return this.readCheckpoint(Command.capture, groupId, paths); }

  private readCheckpoint(command: number, groupId: string, paths?: readonly string[]) {
    return this.call(command, w => {
      w.text(groupId);
      w.byte(paths === undefined ? 0 : 1);
      if (paths) w.paths(paths);
    }, r => r.checkpoint());
  }

  private async replaceView<T>(groupId: string, generation: number, expectedSeq: number, changes: SwitchEntries | WorkspaceEntryFile,
    token: string, proofOnly: boolean, protectedPaths: readonly string[], decode: (response: Reader) => T) {
    if ((token || proofOnly) && !restoreToken.test(token)) throw new WorkspaceError('INVALID_PATH', 'Invalid workspace restore token.');
    let trailer: Buffer | undefined;
    if (isWorkspaceEntryFile(changes)) {
      trailer = await readFile(changes.path);
      if (trailer.length !== changes.bytes) {
        throw new WorkspaceError('AUDIT_UNKNOWN', 'The prepared native branch input changed before installation.');
      }
    }
    return this.call(Command.switchView, w => {
      w.text(groupId); w.long(generation); w.long(expectedSeq); w.text(token); w.byte(Number(proofOnly));
      w.paths(protectedPaths);
      if (!isWorkspaceEntryFile(changes)) w.entries(changes, false);
    }, decode, trailer);
  }

  switchView(groupId: string, generation: number, expectedSeq: number, changes: SwitchEntries | WorkspaceEntryFile, token = '',
    protectedPaths: readonly string[] = []) {
    return this.replaceView(groupId, generation, expectedSeq, changes, token, false, protectedPaths, r => r.checkpoint());
  }

  async installRestoreView(groupId: string, generation: number, expectedSeq: number, changes: SwitchEntries | WorkspaceEntryFile,
    token: string) {
    if (unsigned(expectedSeq, 'installation sequence') === Number.MAX_SAFE_INTEGER) {
      throw new WorkspaceError('WORKSPACE_RESOURCE', 'Workspace sequence space is exhausted.');
    }
    return this.replaceView(groupId, generation, expectedSeq, changes, token, true, [],
      r => this.decodeOpened(r, { group: groupId, generation, token, seq: expectedSeq + 1 }).proof);
  }

  private assertRestoreMount(binding: WorkspaceRestoreRelease) {
    const mount = this.initial!;
    if (binding.instance !== mount.instance || binding.epoch !== mount.epoch || binding.mountRoot !== mount.mountRoot ||
        binding.mountIdentity !== mount.rootIdentity || !restoreToken.test(binding.token) || !digestId.test(binding.checkpointId)) {
      throw new WorkspaceError('STALE', 'Workspace restore operation is not bound to the current mount.');
    }
  }

  releaseRestoreView(binding: WorkspaceRestoreRelease) {
    return this.call(Command.releaseRestore, w => {
      this.assertRestoreMount(binding);
      w.text(binding.group); w.long(binding.generation); w.long(binding.seq); w.text(binding.token);
      w.text(binding.checkpointId); w.text(binding.rootIdentity);
    }, () => {});
  }

  restoreBaseIds(proof: WorkspaceMappingProof, paths: readonly string[]) {
    return this.call(Command.restoreBaseIds, w => {
      this.assertRestoreMount(proof);
      if (!digestId.test(proof.mapping) || !digestId.test(proof.allocations)) {
        throw new WorkspaceError('STALE', 'Workspace restore origin lookup needs a valid installation proof.');
      }
      if (paths.length > maxInspectPaths) throw new WorkspaceError('WORKSPACE_RESOURCE', 'Too many paths requested for workspace restore origins.');
      w.text(proof.group); w.long(proof.generation); w.long(proof.seq); w.text(proof.token);
      w.text(proof.checkpointId); w.text(proof.mapping); w.text(proof.rootIdentity);
      w.word(paths.length);
      for (const path of paths) w.text(path);
    }, r => {
      if (r.word() !== paths.length) throw new WorkspaceError('WORKSPACE_PROTOCOL', 'Workspace restore origin count does not match the request.');
      const ids: (string | null)[] = [];
      for (let i = 0; i < paths.length; ++i) {
        const id = r.integer();
        if (id >= 2 ** 48) throw new WorkspaceError('WORKSPACE_PROTOCOL', 'Invalid workspace restore origin identity.');
        ids.push(id ? String(id) : null);
      }
      return ids;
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

/** Native journals share the project catalog but are private to each team and branch. */
export function nativeWorkspaceGroup(groupId: string, teamId?: string): string {
  return teamId === undefined ? groupId : `${teamId}:${groupId}`;
}

/** Mount a single native volume for the team and execution epoch. */
export async function mountWorkspace(baseline: Baseline, epoch: number, registration?: MountRegistration): Promise<Workspace> {
  const signal = registration?.signal;
  signal?.throwIfAborted();
  const providerExe = providerPath();
  if (!unsigned(epoch, 'run epoch')) throw new RangeError('Workspace run epoch must be positive.');
  if (directoryIdentity(baseline.root) !== baseline.rootIdentity) {
    throw new WorkspaceError('WORKSPACE_ROOT', 'The real project directory identity changed after baseline capture.');
  }
  const teamId = registration?.teamId;
  if (teamId !== undefined && !restoreToken.test(teamId)) throw new RangeError('Invalid workspace team identifier.');
  const temporary = realpathSync(tmpdir());
  const fromProject = relative(realpathSync(baseline.root), temporary);
  if (!fromProject || !isAbsolute(fromProject) && fromProject !== '..' && !fromProject.startsWith(`..${sep}`)) {
    throw new WorkspaceError('WORKSPACE_ROOT', 'The workspace temporary directory must be outside the real project.');
  }
  if (baseline.gitBaseline && baseline.gitBaseline.version !== 1) {
    throw new WorkspaceError('WORKSPACE_PROTOCOL', 'Unsupported Git workspace baseline version.');
  }
  // A legacy full baseline can still reference a delta written by another team.
  // Bind its original repository for reads without giving it a new write grant.
  const { commonDir, commonIdentity, objectFormat } = baseline.repository;
  if (directoryIdentity(commonDir) !== commonIdentity) {
    throw new WorkspaceError('WORKSPACE_ROOT', 'The Git common directory changed after baseline capture.');
  }
  const git = Bun.which('git');
  if (!git) throw new WorkspaceError('WORKSPACE_PROVIDER_UNAVAILABLE', 'Git is required to read workspace Git objects.');
  const gitEnv = {
    OMP_WORKSPACE_GIT_EXE: realpathSync(git), OMP_WORKSPACE_GIT_COMMON_DIR: commonDir,
    OMP_WORKSPACE_GIT_COMMON_IDENTITY: commonIdentity, OMP_WORKSPACE_GIT_OBJECT_FORMAT: objectFormat,
    OMP_WORKSPACE_GIT_ROOT_IDENTITY: baseline.rootIdentity,
  };
  const key = crypto.randomUUID();
  const instance = registration?.instance ?? crypto.randomUUID();
  const provider = process.platform === 'win32'
    ? await launchWindowsWorkspace(providerExe, windowsHelloTimeout, signal)
    : launchUnixWorkspace(providerExe, { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', TMPDIR: temporary, ...gitEnv, OMP_WORKSPACE_PIPE_KEY: key });
  const control = new Control(provider, epoch, instance, teamId);
  using cancellation = signal && addAbortListener(signal, () => control.abort());
  try {
    if (registration) {
      const pid = provider.pid;
      if (!pid) throw new WorkspaceError('PROVIDER_LOST', 'Workspace provider did not start.');
      // The native process cannot mount until it receives hello. Secure its exact
      // identity in the control DB first, closing the launch-to-journal gap.
      registration.onSpawn({ pid, identity: processIdentity(pid) });
    }
    signal?.throwIfAborted();
    if (process.platform === 'win32') {
      const settings = new Writer();
      for (const value of [key, temporary, temporary, gitEnv.OMP_WORKSPACE_GIT_EXE, gitEnv.OMP_WORKSPACE_GIT_COMMON_DIR,
        gitEnv.OMP_WORKSPACE_GIT_COMMON_IDENTITY, gitEnv.OMP_WORKSPACE_GIT_OBJECT_FORMAT, gitEnv.OMP_WORKSPACE_GIT_ROOT_IDENTITY])
        settings.text(value);
      provider.stdin.write(settings.frame());
    }
    await control.start(key, baseline, registration?.gitDeltaGrant);
    signal?.throwIfAborted();
    if (directoryIdentity(baseline.root) !== baseline.rootIdentity) {
      throw new WorkspaceError('WORKSPACE_ROOT', 'The real project directory identity changed during mount.');
    }
    return control;
  } catch (error) {
    await control.stopFailedStart();
    signal?.throwIfAborted();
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

/** Recheck the exact manifest and marker verified by a stopped restore worker. */
export function nativeCheckpointStamp(root: string, id: string): string {
  if (!/^[0-9a-f]{64}$/.test(id)) throw new WorkspaceError('AUDIT_UNKNOWN', 'Invalid native checkpoint identity.');
  const directory = join(safeControl(root, false), 'checkpoints');
  return ['checkpoint', 'receipt'].map(suffix => {
    const stat = lstatSync(join(directory, `${id}.${suffix}`), { bigint: true });
    if (!stat.isFile()) throw new WorkspaceError('AUDIT_UNKNOWN', 'The native checkpoint evidence is not a regular file.');
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  }).join('/');
}

/** Verify the immutable native manifest and its publication marker, without mounting the stopped view. */
export function assertStoppedWorkspaceCheckpoint(root: string, baselineId: string, groupId: string,
  point: Pick<WorkspaceTail, 'id' | 'seq' | 'generation'>, allowEarlierGeneration = false, signal?: AbortSignal): void {
  const directory = join(safeControl(root, false), 'checkpoints');
  const invalid = () => new WorkspaceError('AUDIT_UNKNOWN', `The stopped native checkpoint for ${groupId} is missing or does not match its confirmed manifest.`);
  if (!/^[0-9a-f]{64}$/.test(point.id)) throw invalid();
  function readRegular(path: string, inspect: (fd: number, size: number) => void) {
    const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!info?.isFile() || info.size > 64n * 1024n * 1024n) throw invalid();
    const fd = openSync(path, 'r');
    try {
      const opened = fstatSync(fd, { bigint: true });
      if (opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size) throw invalid();
      inspect(fd, Number(info.size));
      const after = fstatSync(fd, { bigint: true });
      if (after.size !== info.size || after.mtimeNs !== info.mtimeNs || after.ctimeNs !== info.ctimeNs) throw invalid();
    } finally { closeSync(fd); }
  }
  readRegular(join(directory, `${point.id}.checkpoint`), (fd, size) => {
    const group = Buffer.from(groupId);
    const headerSize = 6 + 8 + baselineId.length + 8 + group.length + 16;
    const buffer = Buffer.allocUnsafe(64 * 1024);
    if (size < headerSize + 24 || headerSize > buffer.length || readSync(fd, buffer, 0, headerSize, null) !== headerSize ||
        buffer.toString('ascii', 0, 6) !== 'OMPC02' || buffer.readBigUInt64LE(6) !== BigInt(baselineId.length) ||
        buffer.toString('ascii', 14, 14 + baselineId.length) !== baselineId) throw invalid();
    const groupAt = 14 + baselineId.length;
    const generationAt = groupAt + 8 + group.length;
    const generation = buffer.readBigUInt64LE(generationAt);
    if (buffer.readBigUInt64LE(groupAt) !== BigInt(group.length) ||
        !buffer.subarray(groupAt + 8, generationAt).equals(group) || generation < 1n ||
        (allowEarlierGeneration ? generation > BigInt(point.generation) : generation !== BigInt(point.generation)) ||
        buffer.readBigUInt64LE(generationAt + 8) !== BigInt(point.seq)) throw invalid();
    const hash = createHash('sha256').update(buffer.subarray(0, headerSize));
    let total = headerSize;
    for (let bytes: number; (bytes = readSync(fd, buffer)) > 0;) {
      signal?.throwIfAborted();
      if ((total += bytes) > size) throw invalid();
      hash.update(bytes === buffer.length ? buffer : buffer.subarray(0, bytes));
    }
    if (total !== size || hash.digest('hex') !== point.id) throw invalid();
  });
  readRegular(join(directory, `${point.id}.receipt`), (fd, size) => {
    const marker = Buffer.allocUnsafe(64);
    if (size !== marker.length || readSync(fd, marker, 0, marker.length, null) !== marker.length ||
        marker.toString('ascii') !== point.id) throw invalid();
  });
}
