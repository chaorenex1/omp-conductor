import { createHash } from 'node:crypto';
import { blobLimit, type VerifyContentOptions } from './content-object-files.ts';

const rangeBytes = 49;
const maxRanges = 4096;
export const maxDeltaRangeBytes = rangeBytes * maxRanges;
const pinPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const notHex = /[^0-9a-f]/;

export type DeltaBase = { digest: string; size: number } & (
  { kind: 'loose' } | { kind: 'git'; pin: string; commit: string; oid: string });
export type ContentDependency = DeltaBase | { kind: 'fragment'; digest: string; size: number };
export type ContentVisit = (bytes: Buffer) => void;
type DeltaRange = { start: number; length: number; fragment?: string };
export type ContentDelta = {
  digest: string; size: number; seal: string; descriptorBytes: number;
  visible: number; base: DeltaBase; ranges: DeltaRange[];
};

export function invalidDelta(digest: string, details: string): never {
  throw new Error(`Corrupt Conductor content delta (${details}): ${digest}`);
}

function isDigest(value: unknown): value is string {
  return typeof value === 'string' && value.length === 64 && !notHex.test(value);
}

function safeSize(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > blobLimit;
}

export type DeltaRow = {
  digest: unknown; size: unknown; version: unknown; base_kind: unknown; base_digest: unknown; base_size: unknown;
  visible: unknown; git_pin: unknown; git_commit: unknown; git_oid: unknown; ranges: unknown; seal: unknown;
};

export function decodeContentDelta(row: DeltaRow, expected: string, expectedSize?: number): ContentDelta {
  const { digest, size, version, base_kind, base_digest, base_size, visible, git_pin, git_commit, git_oid, ranges, seal } = row;
  if (version !== 1 || !isDigest(digest) || digest !== expected || !safeSize(size) ||
      (expectedSize !== undefined && size !== expectedSize) || !isDigest(seal) || !isDigest(base_digest) ||
      base_digest === digest || !safeSize(base_size) || typeof visible !== 'number' || !Number.isSafeInteger(visible) ||
      visible < 1 || visible > Math.min(size, base_size) || !(ranges instanceof Uint8Array) ||
      ranges.byteLength > maxDeltaRangeBytes || ranges.byteLength % rangeBytes !== 0) {
    return invalidDelta(expected, 'descriptor');
  }
  const source = { digest: base_digest, size: base_size };
  let base: DeltaBase;
  if (base_kind === 0 && git_pin === '' && git_commit === '' && git_oid === '') base = { kind: 'loose', ...source };
  else if (base_kind === 1 && typeof git_pin === 'string' && git_pin.length === 36 && pinPattern.test(git_pin) &&
      typeof git_commit === 'string' && (git_commit.length === 40 || git_commit.length === 64) && !notHex.test(git_commit) &&
      typeof git_oid === 'string' && git_oid.length === git_commit.length && !notHex.test(git_oid)) {
    base = { kind: 'git', ...source, pin: git_pin, commit: git_commit, oid: git_oid };
  } else return invalidDelta(digest, 'base binding');

  const prefix = `D1\n${digest}\n${size}\n${base_kind}\n${base_digest}\n${base_size}\n${visible}\n${git_pin}\n${git_commit}\n${git_oid}\n`;
  if (createHash('sha256').update(prefix, 'ascii').update(ranges).digest('hex') !== seal) return invalidDelta(digest, 'seal');
  const bytes = Buffer.from(ranges.buffer, ranges.byteOffset, ranges.byteLength);
  const decoded: DeltaRange[] = [];
  let previousEnd = 0;
  let previousGrid = -1;
  let previousTag = -1;
  for (let at = 0; at < bytes.length; at += rangeBytes) {
    const tag = bytes[at];
    // An out-of-range u64 becomes a number >= 2^53, never a safe integer.
    const start = Number(bytes.readBigUInt64LE(at + 1));
    const length = Number(bytes.readBigUInt64LE(at + 9));
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length) || start < previousEnd || start >= size ||
        length < 1 || length > size - start) return invalidDelta(digest, 'range bounds');
    const end = start + length;
    const grid = Math.floor(start / blobLimit);
    if (tag === 0) {
      if (end > visible || (previousTag === 0 && start === previousEnd)) return invalidDelta(digest, 'zero range');
      for (let i = at + 17; i < at + rangeBytes; i++) if (bytes[i] !== 0) return invalidDelta(digest, 'zero range payload');
      decoded.push({ start, length });
    } else if (tag === 1) {
      if (length > blobLimit || Math.floor((end - 1) / blobLimit) !== grid ||
          (previousTag === 1 && start === previousEnd && grid === previousGrid)) return invalidDelta(digest, 'fragment grid');
      const fragment = bytes.toString('hex', at + 17, at + rangeBytes);
      if (fragment === digest) return invalidDelta(digest, 'self reference');
      decoded.push({ start, length, fragment });
    } else return invalidDelta(digest, 'range tag');
    previousEnd = end;
    previousGrid = grid;
    previousTag = tag;
  }
  return { digest, size, seal, visible, base, ranges: decoded, descriptorBytes: ranges.byteLength + prefix.length + seal.length };
}

/** Both sync and async readers provide the entire base, even where replacement bytes obscure it. */
export function reconstructContentDelta(delta: ContentDelta, fragment: (digest: string, size: number) => Buffer,
  visit?: ContentVisit, options?: VerifyContentOptions) {
  const hash = createHash('sha256');
  let raw = 0, output = 0, current = 0;
  let zeros: Buffer | undefined;
  function emit(bytes: Buffer) {
    options?.signal?.throwIfAborted();
    hash.update(bytes);
    visit?.(bytes);
    options?.onBytes?.(bytes.length);
    output += bytes.length;
  }
  function zero(length: number) {
    // Never size the padding buffer from the logical sparse extent.
    zeros ??= Buffer.alloc(Math.min(blobLimit, delta.size));
    while (length > 0) {
      const bytes = Math.min(length, zeros.length);
      emit(bytes === zeros.length ? zeros : zeros.subarray(0, bytes));
      length -= bytes;
    }
  }
  function overlay(until: number, base?: Buffer, offset = 0) {
    while (output < until) {
      const range = delta.ranges[current];
      if (range?.start === output) {
        current++;
        if (range.fragment === undefined) zero(range.length);
        else emit(fragment(range.fragment, range.length));
        continue;
      }
      const end = Math.min(until, range?.start ?? delta.size);
      if (base) emit(base.subarray(output - offset, end - offset));
      else zero(end - output);
    }
  }
  return {
    base(bytes: Buffer, offset: number) {
      options?.signal?.throwIfAborted();
      if (offset !== raw || !bytes.length || bytes.length > delta.base.size - raw) return invalidDelta(delta.digest, 'base length');
      raw += bytes.length;
      overlay(Math.min(raw, delta.visible), bytes, offset);
    },
    finish() {
      if (raw !== delta.base.size || output < delta.visible) return invalidDelta(delta.digest, 'base length');
      overlay(delta.size);
      options?.signal?.throwIfAborted();
      if (output !== delta.size || current !== delta.ranges.length || hash.digest('hex') !== delta.digest) {
        return invalidDelta(delta.digest, 'target digest');
      }
    },
  };
}
