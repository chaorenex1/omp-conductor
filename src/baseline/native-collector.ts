import type { Database } from 'bun:sqlite';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { dirname, isAbsolute, join } from 'node:path';
import { collectionProtocol as version, providerPath, WorkspaceError } from '../../bin/workspace-component.mjs';
import { checkedContentPaths, contentDigest, objectTempName } from '../storage/content-object-files.ts';
import { requireContentObjects, withContentReaderAsync } from '../storage/content-objects.ts';
import { processIdentity } from '../storage/process-identity.ts';
import { protectContentWriter } from '../storage/workspace-object-maintenance.ts';
import { decode, directoryIdentity } from './baseline-git.ts';

export type NativeStamp = { identity: string; version: string; size: number; mode: number; writeExcluded: boolean };
export type NativeDirectory = { stamp: NativeStamp; nested: boolean; entries: { name: string; stamp: NativeStamp }[] };
export type NativeObject = NativeStamp & { object: string; reusedPrior: boolean };
export type NativeResult<T> = { path: string; ok: true; value: T } | { path: string; ok: false; code: string; message: string };
type Target = { path: string; identity?: string; version?: string };
type ReadTarget = Target & {
  /** Same-path bytes already pinned by an admitted image or a durable immutable source. */
  existing?: { object: string; size: number };
};
type WireTarget = Required<Target> & { prior: string; priorSize: number };
type WireObject = NativeObject & { deltaSeal?: string };
type ChildOwner = { pid: number; identity: string };
export type NativeCaptureStats = {
  busyRetries: number; blockedFrames: number; walPeakBytes: number; batches: number;
  checkpointMs: number; drainMs: number; writeMs: number;
  peakPayloadBytes: number; peakPendingEntries: number; peakStreams: number;
  objectsReused: number; bytesReused: number; objectsWritten: number; bytesWritten: number; bytesVerifiedInCas: number;
};
export type NativeCollector = {
  list(requests: readonly Target[]): Promise<NativeResult<NativeDirectory>[]>;
  read(requests: readonly ReadTarget[]): Promise<NativeResult<NativeObject>[]>;
  flush(): Promise<void>;
};
type Options = {
  rootIdentity?: string;
  signal?: AbortSignal;
  assertAuthority?: () => void;
  admitWriter?: (db: Database) => void;
  readers?: 1 | 2 | 4 | 8;
  deadlineMs?: number;
  operation?: string;
  database?: string;
  databaseIdentity?: string;
  legacyLooseObjects?: true;
  onSpawn?: (owner: ChildOwner) => void;
  onStats?: (stats: NativeCaptureStats) => void;
  onReadBytes?: (bytes: number) => void;
};

const envelopeSize = 17;
const maxFrame = 1024 * 1024;
export const nativeCaptureBatchSize = 256;
const Command = { hello: 1, list: 2, read: 3, flush: 4, close: 5, cancel: 6 } as const;
const Reply = { ack: 0, page: 1, directory: 2, files: 3, itemError: 4, closed: 5, progress: 6, heartbeat: 7 } as const;

function protocolError(message: string) { return new WorkspaceError('WORKSPACE_PROTOCOL', message); }
function lost(message: string) { return new WorkspaceError('PROVIDER_LOST', message); }

class Input {
  private offset = 0;
  constructor(private readonly data: Buffer) {}
  private take(size: number) {
    const at = this.offset;
    this.offset += size;
    if (this.offset > this.data.length) throw protocolError('Truncated native collection response.');
    return at;
  }
  u8() { return this.data.readUInt8(this.take(1)); }
  u32() { return this.data.readUInt32LE(this.take(4)); }
  u64() {
    const value = Number(this.data.readBigUInt64LE(this.take(8)));
    if (!Number.isSafeInteger(value)) throw protocolError('Native collection response exceeds the integer range.');
    return value;
  }
  bool() {
    const value = this.u8();
    if (value > 1) throw protocolError('Invalid native collection boolean.');
    return value !== 0;
  }
  text() {
    const size = this.u32();
    const offset = this.take(size);
    const text = decode(this.data.subarray(offset, offset + size));
    if (text.includes('\0')) throw protocolError('Native collection text contains NUL.');
    return text;
  }
  stamp(): NativeStamp {
    const identity = this.text(), version = this.text(), size = this.u64(), mode = this.u32(), writeExcluded = this.bool();
    if (mode !== 0 && mode !== 0o040000 && mode !== 0o100644 && mode !== 0o100755) {
      throw protocolError('Invalid native collection file mode.');
    }
    return { identity, version, size, mode, writeExcluded };
  }
  done() {
    if (this.offset !== this.data.length) throw protocolError('Trailing data in native collection response.');
  }
}

class Output {
  readonly bytes: Buffer;
  private offset = 0;
  constructor(id: number, command: number, bytes: number) {
    if (bytes > maxFrame - envelopeSize) throw protocolError('Native collection request exceeds frame size.');
    this.bytes = Buffer.allocUnsafe(4 + envelopeSize + bytes);
    this.u32(envelopeSize + bytes);
    this.u32(version);
    this.u32(id);
    this.u32(1); // Low half of the fixed private-pipe epoch.
    this.u32(0);
    this.u8(command);
  }
  u8(value: number) { this.offset = this.bytes.writeUInt8(value, this.offset); }
  u32(value: number) { this.offset = this.bytes.writeUInt32LE(value, this.offset); }
  u64(value: number) { this.offset = this.bytes.writeBigUInt64LE(BigInt(value), this.offset); }
  text(value: string) {
    const at = this.offset;
    if (value.includes('\0')) throw protocolError('Native collection text contains NUL.');
    const count = this.bytes.write(value, at + 4, this.bytes.length - at - 4, 'utf8');
    this.u32(count);
    this.offset += count;
  }
}

const textSize = (value: string) => 4 + Buffer.byteLength(value);
type Response = { receive(kind: number, input: Input): boolean; finish(): void; fail(error: unknown): void };
type Waiting = { seats: number; send(): void; fail(error: unknown): void };

class Link {
  private id = 0;
  private active = 0;
  private failed?: { error: unknown };
  private pending = new Map<number, Response>();
  private waiting: Waiting[] = [];
  private watchdog?: ReturnType<typeof setTimeout>;
  private lastActivity = 0;
  private header = Buffer.allocUnsafe(4);
  private body?: Buffer;
  private offset = 0;
  private closed = false;

  constructor(private readonly child: ChildProcessWithoutNullStreams, private readonly timeout: number,
    private readonly checkAuthority: () => void, private readonly onReadBytes?: (bytes: number) => void) {
    child.stdout.on('data', (bytes: Buffer) => {
      if (this.failed) return;
      try { this.receive(bytes); }
      catch (error) { this.fail(error); }
    });
    let stderr = '';
    child.stderr.on('data', (data: Buffer) => {
      if (stderr.length < 4096) stderr += data.toString('utf8', 0, 4096 - stderr.length);
    });
    child.once('close', (code, signal) => {
      if (!this.closed || code !== 0) {
        this.fail(lost(`Native collection exited unexpectedly (${code ?? signal}). ${stderr.trim()}`.trimEnd()));
      }
    });
    child.stdout.on('error', error => this.fail(error));
    child.stdin.on('error', error => this.fail(error));
    child.on('error', error => this.fail(error));
  }

  private receive(bytes: Buffer) {
    let from = 0;
    while (from < bytes.length) {
      if (this.body) {
        const size = Math.min(bytes.length - from, this.body.length - this.offset);
        bytes.copy(this.body, this.offset, from, from + size);
        this.offset += size;
        from += size;
        if (this.offset === this.body.length) {
          const frame = this.body;
          this.body = undefined;
          this.offset = 0;
          this.frame(frame);
        }
        continue;
      }
      const size = Math.min(bytes.length - from, this.header.length - this.offset);
      bytes.copy(this.header, this.offset, from, from + size);
      this.offset += size;
      from += size;
      if (this.offset !== this.header.length) continue;
      const length = this.header.readUInt32LE(0);
      if (length < envelopeSize || length > maxFrame) throw protocolError('Invalid native collection frame size.');
      this.offset = 0;
      if (length <= bytes.length - from) {
        this.frame(bytes.subarray(from, from + length));
        from += length;
      } else this.body = Buffer.allocUnsafe(length);
    }
  }

  private frame(bytes: Buffer) {
    const input = new Input(bytes);
    const protocol = input.u32(), id = input.u32(), epoch = input.u64(), failed = input.bool();
    if (protocol !== version || epoch !== 1) throw protocolError('Native collection protocol or epoch does not match.');
    if (failed) {
      const error = new WorkspaceError(input.text(), input.text());
      input.done();
      throw error;
    }
    const kind = input.u8();
    if (kind === Reply.heartbeat && id === 0 && !this.closed) {
        input.done();
        if (this.pending.size) this.lastActivity = performance.now();
        return;
    }
    const response = this.pending.get(id);
    if (!response) throw protocolError('Unexpected native collection response.');
    const complete = response.receive(kind, input);
    input.done();
    this.lastActivity = performance.now();
    if (!complete) return;
    this.pending.delete(id);
    response.finish();
    this.pump();
    this.monitor();
  }

  fail(error: unknown) {
    if (this.failed) return;
    this.failed = { error };
    clearTimeout(this.watchdog);
    this.watchdog = undefined;
    for (const response of this.pending.values()) response.fail(error);
    this.pending.clear();
    for (const request of this.waiting) request.fail(error);
    this.waiting.length = 0;
    // Cancel if the pipe is still writable; EOF is also a native cancellation.
    // An in-flight transaction can still settle, so retain custody until exit.
    const stdin = this.child.stdin;
    if (this.id && stdin.writable) stdin.end(new Output(this.id + 1, Command.cancel, 0).bytes);
    else stdin.destroy();
  }

  private monitor() {
    if (!this.pending.size && !this.waiting.length) {
      clearTimeout(this.watchdog);
      this.watchdog = undefined;
      return;
    }
    if (this.watchdog !== undefined) return;
    // Queued work shares the transport's activity window. Native deadlines
    // still detect stalled individual work when another file is advancing.
    const remaining = this.timeout + Math.min(1000, this.timeout) - (performance.now() - this.lastActivity);
    if (remaining <= 0) {
      this.fail(new WorkspaceError('DEADLINE', 'Native collection did not make progress.'));
      return;
    }
    this.watchdog = setTimeout(() => {
      this.watchdog = undefined;
      this.monitor();
    }, remaining);
  }

  private pump() {
    while (!this.failed && this.waiting.length && this.active + this.waiting[0]!.seats <= nativeCaptureBatchSize) {
      const next = this.waiting.shift()!;
      next.send();
    }
  }

  private request<T>(command: number, seats: number, size: number, encode: (out: Output, ms: number) => void,
    receive: Response['receive'], result: () => T): Promise<T> {
    if (this.failed) return Promise.reject(this.failed.error);
    if (!this.pending.size && !this.waiting.length) this.lastActivity = performance.now();
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    this.waiting.push({ seats, fail: reject, send: () => {
      try {
        this.checkAuthority();
        const id = this.id + 1;
        const output = new Output(id, command, size);
        encode(output, this.timeout);
        this.id = id;
        this.active += seats;
        this.pending.set(id, { receive, fail: reject, finish: () => {
          this.active -= seats;
          resolve(result());
        } });
        this.child.stdin.write(output.bytes);
      } catch (error) {
        reject(error);
        this.fail(error);
      }
    } });
    this.pump();
    this.monitor();
    return promise;
  }

  hello(key: string, root: string, rootIdentity: string, database: string, databaseIdentity: string, operation: string,
    ownershipIdentity: string, readers: number, legacy: boolean) {
    const size = textSize(key) + textSize(root) + textSize(rootIdentity) + textSize(database) + textSize(databaseIdentity) +
      textSize(operation) + textSize(ownershipIdentity) + 2;
    return this.request(Command.hello, 0, size, out => {
      out.text(key);
      out.text(root);
      out.text(rootIdentity);
      out.text(database);
      out.text(databaseIdentity);
      out.text(operation);
      out.text(ownershipIdentity);
      out.u8(readers);
      out.u8((legacy ? 1 : 0) | (this.onReadBytes ? 2 : 0));
    }, expectAck, () => undefined);
  }

  batch<T extends NativeDirectory | WireObject>(listing: boolean, targets: readonly ReadTarget[]): Promise<NativeResult<T>[]> {
    if (targets.length > nativeCaptureBatchSize) return Promise.reject(new RangeError('Too many paths in a native collection batch.'));
    if (!targets.length) return Promise.resolve([]);
    const requests: WireTarget[] = [];
    const segments: { first: number; last: number; bytes: number }[] = [];
    const capacity = maxFrame - envelopeSize;
    let first = 0, bytes = 8;
    for (const { path, identity = '', version = '', existing } of targets) {
      if (existing && (existing.object.length !== 64 || !contentDigest.test(existing.object) ||
          !Number.isSafeInteger(existing.size) || existing.size < 0)) {
        return Promise.reject(new Error('Invalid admitted-content reference for native collection.'));
      }
      const prior = existing?.object ?? '', priorSize = existing?.size ?? 0;
      const weight = textSize(path) + textSize(identity) + textSize(version) + (listing ? 0 : textSize(prior) + 8);
      if (weight > capacity - 8) return Promise.reject(new RangeError('Native collection path exceeds transport capacity.'));
      if (bytes + weight > capacity) {
        segments.push({ first, last: requests.length, bytes });
        first = requests.length;
        bytes = 8;
      }
      requests.push({ path, identity, version, prior, priorSize });
      bytes += weight;
    }
    if (!segments.length) return this.batchFrame<T>(listing, requests, bytes);
    segments.push({ first, last: requests.length, bytes });
    return Promise.all(segments.map(({ first, last, bytes }) => this.batchFrame<T>(listing, requests.slice(first, last), bytes)))
      .then(results => results.flat());
  }

  private batchFrame<T extends NativeDirectory | WireObject>(listing: boolean, requests: readonly WireTarget[], bytes: number) {
    const parts = new Map<number, { pages: number; entries: NativeDirectory['entries'] }>();
    const samples = !listing && this.onReadBytes ? new Map<number, number>() : undefined;
    const values = new Array<NativeResult<T>>(requests.length);
    let count = 0;
    const index = (input: Input) => {
      const at = input.u32();
      if (at >= values.length || values[at] !== undefined) throw protocolError('Unexpected path in native collection response.');
      return at;
    };
    const complete = (at: number, value: NativeDirectory | WireObject) => {
      values[at] = { path: requests[at]!.path, ok: true, value: value as T };
      count++;
    };
    return this.request(listing ? Command.list : Command.read, requests.length, bytes, (out, ms) => {
      out.u32(ms);
      out.u32(requests.length);
      for (const target of requests) {
        out.text(target.path);
        out.text(target.identity);
        out.text(target.version);
        if (!listing) { out.text(target.prior); out.u64(target.priorSize); }
      }
    }, (kind, input) => {
      switch (kind) {
        case Reply.page: {
          if (!listing) throw protocolError('Unexpected native directory page.');
          const at = index(input), sequence = input.u32(), n = input.u32();
          let part = parts.get(at);
          if (!part) parts.set(at, part = { pages: 0, entries: [] });
          if (!n || n > 128 || sequence !== part.pages) throw protocolError('Invalid native directory page sequence or size.');
          for (let i = 0; i < n; i++) part.entries.push({ name: input.text(), stamp: input.stamp() });
          part.pages++;
          return false;
        }
        case Reply.directory: {
          if (!listing) throw protocolError('Unexpected native directory reply.');
          const at = index(input), pages = input.u32(), count = input.u64();
          const stamp = input.stamp(), nested = input.bool();
          const part = parts.get(at);
          if ((part?.pages ?? 0) !== pages || (part?.entries.length ?? 0) !== count || (nested && count)) {
            throw protocolError('Incomplete native directory listing.');
          }
          complete(at, { stamp, nested, entries: part?.entries ?? [] });
          parts.delete(at);
          break;
        }
        case Reply.files: {
          if (listing) throw protocolError('Unexpected native object reply.');
          const n = input.u32();
          if (!n || n > values.length - count) throw protocolError('Invalid native object reply size.');
          for (let i = 0; i < n; i++) {
            const at = index(input), stamp = input.stamp(), object = input.text(), reusedPrior = input.bool();
            const deltaSeal = input.text();
            if (object.length !== 64 || !contentDigest.test(object)) throw protocolError('Invalid native object digest.');
            if (deltaSeal && (deltaSeal.length !== 64 || !contentDigest.test(deltaSeal))) {
              throw protocolError('Invalid native object delta seal.');
            }
            if (reusedPrior && (requests[at]!.prior !== object || requests[at]!.priorSize !== stamp.size)) {
              throw protocolError('Native collection reused a different admitted object.');
            }
            if (samples) {
              const remainder = stamp.size - (samples.get(at) ?? 0);
              if (remainder < 0) throw protocolError('Native collection progress exceeded file size.');
              if (remainder) this.onReadBytes?.(remainder);
              samples.delete(at);
            }
            const value: WireObject = { ...stamp, object, reusedPrior };
            if (deltaSeal) value.deltaSeal = deltaSeal;
            complete(at, value);
          }
          break;
        }
        case Reply.progress: {
          if (listing) throw protocolError('Unexpected native read progress.');
          const at = index(input), bytes = input.u64();
          if (!bytes) throw protocolError('Invalid native read progress.');
          if (samples) {
            const sampled = (samples.get(at) ?? 0) + bytes;
            if (!Number.isSafeInteger(sampled)) throw protocolError('Invalid native read progress.');
            samples.set(at, sampled);
            this.onReadBytes?.(bytes);
          }
          return false;
        }
        case Reply.itemError: {
          const at = index(input);
          values[at] = { path: requests[at]!.path, ok: false, code: input.text(), message: input.text() };
          parts.delete(at);
          samples?.delete(at);
          count++;
          break;
        }
        default: throw protocolError('Unexpected native collection reply.');
      }
      return count === values.length;
    }, () => values);
  }

  flush() { return this.request(Command.flush, 0, 0, () => {}, expectAck, () => undefined); }

  close() {
    let stats: NativeCaptureStats;
    return this.request(Command.close, 0, 0, () => {}, (kind, input) => {
      if (kind !== Reply.closed) throw protocolError('Unexpected native collection close reply.');
      stats = {
        busyRetries: input.u64(), blockedFrames: input.u64(), walPeakBytes: input.u64(), batches: input.u64(),
        checkpointMs: input.u64() / 1000, drainMs: input.u64() / 1000, writeMs: input.u64() / 1000,
        peakPayloadBytes: input.u64(), peakPendingEntries: input.u64(), peakStreams: input.u64(),
        objectsReused: input.u64(), bytesReused: input.u64(), objectsWritten: input.u64(), bytesWritten: input.u64(),
        bytesVerifiedInCas: input.u64(),
      };
      this.closed = true;
      return true;
    }, () => stats);
  }
}

function expectAck(kind: number) {
  if (kind !== Reply.ack) throw protocolError('Unexpected native collection acknowledgement.');
  return true;
}

/** An authenticated child owns content writes; no work starts before its process identity is enrolled. */
export async function withNativeCollector<T>(root: string, options: Options, use: (collector: NativeCollector) => Promise<T>): Promise<T> {
  const { signal } = options;
  const readers = options.readers ?? 4;
  const timeout = options.deadlineMs ?? 30_000;
  if (readers !== 1 && readers !== 2 && readers !== 4 && readers !== 8) throw new RangeError('Invalid native collection reader count.');
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 300_000) throw new RangeError('Invalid native collection deadline.');
  const verificationAbort = new AbortController();
  const checkAuthority = () => {
    signal?.throwIfAborted();
    verificationAbort.signal.throwIfAborted();
    options.assertAuthority?.();
  };
  checkAuthority();
  const observedRoot = directoryIdentity(root);
  const rootIdentity = options.rootIdentity ?? observedRoot;
  if (observedRoot !== rootIdentity) throw new WorkspaceError('WORKSPACE_ROOT', 'The authorized collection root changed.');
  const operation = options.operation ?? crypto.randomUUID();
  objectTempName(operation);
  const paths = checkedContentPaths(root);
  const database = options.database ?? paths.file;
  const bootstrapDatabase = join(dirname(paths.file), `.objects-bootstrap-${operation}`, 'objects.db');
  if (!isAbsolute(database) || (database !== paths.file && database !== bootstrapDatabase)) {
    throw new Error('Native collection requires the active catalog or its operation-owned private catalog.');
  }
  const databaseIdentity = options.databaseIdentity ?? '';
  if (database === paths.file) {
    if (databaseIdentity) throw new Error('Private catalog identity cannot authorize the active catalog.');
    if (!paths.bind()) throw new Error('Missing active Conductor object catalog.');
  } else if (!/^\d+:\d+$/.test(databaseIdentity)) {
    throw new Error('Native collection requires the reserved private catalog file identity.');
  }
  using protection = { [Symbol.dispose]: protectContentWriter(root) };
  if (database === paths.file) {
    requireContentObjects(root);
    paths.check();
  }
  const key = crypto.randomUUID();
  const child = spawn(providerPath(), ['--collect'], {
    env: { ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }),
      OMP_WORKSPACE_PIPE_KEY: key },
    stdio: 'pipe', windowsHide: true,
  });
  const { promise: exit, resolve: exited } = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>();
  child.once('close', (code, signal) => exited({ code, signal }));
  const link = new Link(child, timeout, checkAuthority, options.onReadBytes);
  let reaper: ReturnType<typeof setTimeout> | undefined;
  let releaseChild: (() => void) | undefined;
  let verification = Promise.resolve();
  let rejectedReuses = 0, rejectedReuseBytes = 0, verifiedDeltaBytes = 0;
  const verificationOptions = {
    signal: verificationAbort.signal,
    onBytes(bytes: number) { verifiedDeltaBytes += bytes; },
  };
  let accepting = true;
  const requireOpen = () => {
    if (!accepting) throw new Error('Native collection is closing.');
  };
  const stop = (error: unknown) => {
    verificationAbort.abort(error);
    link.fail(error);
    reaper ??= setTimeout(() => { child.kill('SIGKILL'); }, 1000);
  };
  const abort = () => stop(signal?.reason);
  signal?.addEventListener('abort', abort, { once: true });
  try {
    checkAuthority();
    if (!child.pid) throw lost('Native collector process did not start.');
    const owner = { pid: child.pid, identity: processIdentity(child.pid) };
    const admitted = protectContentWriter(root, owner, operation, options.admitWriter);
    releaseChild = admitted;
    const ownershipIdentity = admitted.ownershipIdentity;
    if (!ownershipIdentity) throw new Error('Native collection requires an admitted stream custody witness.');
    options.onSpawn?.(owner);
    paths.bind();
    await link.hello(key, root, rootIdentity, database, databaseIdentity, operation, ownershipIdentity, readers,
      options.legacyLooseObjects === true);
    const result = await use({
      async list(targets) { requireOpen(); return link.batch<NativeDirectory>(true, targets); },
      async read(targets) {
        requireOpen();
        if (database !== paths.file && targets.some(target => target.existing)) {
          throw new Error('A private native catalog cannot reuse an admitted-content reference.');
        }
        const results = await link.batch<WireObject>(false, targets);
        if (!results.some(result => result.ok && (result.value.deltaSeal || result.value.reusedPrior))) return results;
        if (database !== paths.file) throw protocolError('A private native catalog cannot reuse an admitted delta.');
        // Native sampling proves the real file, not the historical winner. Retain writer
        // custody and verify at most one bounded D1 stream at a time, even across reads.
        const checked = verification.then(async () => {
          checkAuthority();
          paths.check();
          await withContentReaderAsync(root, async reader => {
            const proofs = new Map<string, string | undefined>();
            for (const [index, result] of results.entries()) {
              if (!result.ok || (!result.value.deltaSeal && !result.value.reusedPrior)) continue;
              const { object, size, deltaSeal } = result.value;
              let message: string | undefined, pendingProof: string | undefined;
              try {
                const location = deltaSeal ? undefined : reader.locate(object, size);
                if (options.legacyLooseObjects && location?.kind !== 'loose') {
                  throw new Error(`Legacy baseline requires a registered loose object: ${object}`);
                }
                const seal = deltaSeal ?? (location?.kind === 'delta' ? location.seal : undefined);
                if (seal) {
                  const key = `${object}:${size}:${seal}`;
                  if (proofs.has(key)) message = proofs.get(key);
                  else {
                    pendingProof = key;
                    await reader.verifyDeltaAsync(object, size, seal, verificationOptions);
                  }
                }
              } catch (error) {
                message = error instanceof Error ? error.message : String(error);
              }
              if (pendingProof) {
                checkAuthority();
                proofs.set(pendingProof, message);
              }
              if (message !== undefined) {
                rejectedReuses++;
                rejectedReuseBytes += size;
                results[index] = { path: result.path, ok: false, code: 'WORKSPACE_OBJECT_STORE', message };
              } else if (deltaSeal) delete result.value.deltaSeal;
            }
          });
          checkAuthority();
          paths.check();
          return results;
        });
        verification = checked.then(() => {}, () => {});
        return checked;
      },
      async flush() { requireOpen(); await link.flush(); },
    });
    accepting = false;
    await link.flush();
    await verification;
    const stats = await link.close();
    reaper ??= setTimeout(() => { child.kill('SIGKILL'); }, timeout);
    const ended = await exit;
    clearTimeout(reaper);
    reaper = undefined;
    if (ended.code !== 0) throw lost(`Native collection exited unexpectedly (${ended.code ?? ended.signal}).`);
    checkAuthority();
    stats.objectsReused -= rejectedReuses;
    stats.bytesReused -= rejectedReuseBytes;
    stats.bytesVerifiedInCas += verifiedDeltaBytes;
    options.onStats?.(stats);
    return result;
  } catch (error) {
    stop(error);
    throw error;
  } finally {
    accepting = false;
    signal?.removeEventListener('abort', abort);
    await exit;
    await verification;
    clearTimeout(reaper);
    releaseChild?.();
  }
}
