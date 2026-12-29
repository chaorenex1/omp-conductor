import { createHash } from 'node:crypto';
import { checkedPath, hashPattern, validEntry, type PackedEntry } from './version-record.ts';

export type MerklePathRules = 'exact-v1' | 'ascii-fold-v1';
export const merklePathRules: MerklePathRules = process.platform === 'win32' ? 'ascii-fold-v1' : 'exact-v1';
export const liveSpace = 'A';
export const directorySpace = 'D';
export const identitySpace = 'I';
const terminator = '\0';
const originMarker = '\x01';
const headerSize = 20;
const magic = 0x4f4d5000; // OMP page family; low byte binds the goal format.
const format = 11;
const maxPageSlots = 1024;
// Three refs may exceed the byte target: splitting the fourth must permit a 2+2 split,
// even when each separator already consumes most of a page.
export const branchPackingFloor = 3;
export const merklePageBudget = 16 * 1024;
export const merklePageSlots = 64;
export interface MerklePageLayout { readonly slots: number; readonly budget: number; }
export const defaultPageLayout: MerklePageLayout = { slots: merklePageSlots, budget: merklePageBudget };

export function checkPageLayout({ slots, budget }: MerklePageLayout): void {
  if (!Number.isSafeInteger(slots) || slots < branchPackingFloor || slots > maxPageSlots ||
      budget !== Infinity && (!Number.isSafeInteger(budget) || budget < headerSize || budget > 0xffffffff)) {
    throw new Error('invalid Merkle page layout bounds');
  }
}

export function foldPath(path: string, rules: MerklePathRules): string {
  return rules === 'ascii-fold-v1' ? path.replace(/[A-Z]/g, letter => letter.toLowerCase()) : path;
}
export const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
// Portable names exclude control characters. A name sorts before its descendants; the
// reserved suffixes hold its single folded live record and any exact-spelling origin records.
export const components = (path: string) => path.replaceAll('/', terminator) + terminator;
const pathOf = (parts: string) => parts.slice(0, -1).replaceAll(terminator, '/');
export const pathStem = (path: string, rules: MerklePathRules) => liveSpace + components(foldPath(path, rules));
export const afterPrefix = (prefix: string) => prefix.slice(0, -1) + originMarker;
export const liveKey = (stem: string) => stem + terminator;
export const originKey = (stem: string, path: string) => stem + originMarker + path;
export const descendantsStart = (stem: string) => stem + '\x02';
export const directoryPrefix = (parent: string, rules: MerklePathRules) =>
  directorySpace + components(foldPath(parent, rules)) + terminator;
export const identityPrefix = (id: string) => identitySpace + JSON.stringify(id) + terminator;
export function directoryKey(stem: string): string {
  const parent = stem.lastIndexOf(terminator, stem.length - 2);
  return (parent === -1 ? directorySpace + terminator : directorySpace + stem.slice(1, parent + 1)) +
    terminator + stem.slice(parent === -1 ? 1 : parent + 1, -1);
}
export const identityKey = (id: string, stem: string) => identityPrefix(id) + stem.slice(1);
export const directoryLiveKey = (prefix: string, key: string) =>
  liveKey(liveSpace + (prefix.length === 3 ? '' : prefix.slice(1, -1)) + key.slice(prefix.length) + terminator);
export const identityLiveKey = (prefix: string, key: string) => liveKey(liveSpace + key.slice(prefix.length));

export type LiveValue = readonly [path: string, entry: PackedEntry];
export type LeafValue = LiveValue | string | null;
export type LeafItem = { key: string; value: LeafValue; bytes: number };
export type PageRef = { hash: string; level: number; min: string; max: string; count: number };
export type Page = { level: 0; items: LeafItem[] } | { level: number; items: PageRef[] };
export type Node = PageRef | Page;
export const isRef = (node: Node): node is PageRef => 'hash' in node;
export const isLeaf = (page: Page): page is { level: 0; items: LeafItem[] } => page.level === 0;
export const sameRef = (a: PageRef, b: PageRef) => a.hash === b.hash && a.level === b.level &&
  a.min === b.min && a.max === b.max && a.count === b.count;
export const leafItem = (key: string, value: LeafValue): LeafItem => ({ key, value, bytes: 8 + key.length * 2 + jsonSize(value) });
const jsonSize = (value: LeafValue) => value === null ? 0 : Buffer.byteLength(JSON.stringify(value));
export const branchItemSize = (ref: PageRef) => 48 + (ref.min.length + ref.max.length) * 2;
export const pageSize = (page: Page) => headerSize + (isLeaf(page) ? page.items.reduce((n, item) => n + item.bytes, 0)
  : page.items.reduce((n, ref) => n + branchItemSize(ref), 0));
export const pageHeaderSize = headerSize;
export const pageDigest = (body: Uint8Array) => createHash('sha256').update(body).digest('hex');
export const keyBytes = (key: string) => Buffer.from(key, 'utf16le').swap16();
export const bytesKey = (bytes: Uint8Array) => Buffer.from(bytes).swap16().toString('utf16le');

function validateFolded(parts: string, rules: MerklePathRules): void {
  if (!parts.endsWith(terminator)) throw new Error('unterminated component key');
  const path = pathOf(parts);
  checkedPath(path);
  if (foldPath(path, rules) !== path || components(path) !== parts) throw new Error('invalid platform path key');
}

function json(text: string): unknown {
  const value: unknown = JSON.parse(text);
  if (JSON.stringify(value) !== text) throw new Error('noncanonical leaf value');
  return value;
}

function validateKey(key: string, rules: MerklePathRules): 'live' | 'origin' | 'index' {
  switch (key[0]) {
    case liveSpace: {
      if (key.endsWith(terminator + terminator)) {
        validateFolded(key.slice(1, -1), rules);
        return 'live';
      }
      const marker = key.indexOf(originMarker);
      if (marker > 1) {
        const path = key.slice(marker + 1);
        checkedPath(path);
        if (key === originKey(pathStem(path, rules), path)) return 'origin';
      }
      break;
    }
    case directorySpace: {
      const separator = key.indexOf(terminator + terminator);
      if (separator >= 1) {
        const parent = key.slice(1, separator + 1);
        if (parent !== terminator) validateFolded(parent, rules);
        const name = key.slice(separator + 2);
        if (name && !name.includes(terminator) && !name.includes('/')) {
          validateFolded(name + terminator, rules);
          return 'index';
        }
      }
      break;
    }
    case identitySpace: {
      const separator = key.indexOf(terminator);
      if (separator > 1 && typeof json(key.slice(1, separator)) === 'string') {
        validateFolded(key.slice(separator + 1), rules);
        return 'index';
      }
      break;
    }
  }
  throw new Error('invalid page key');
}

function validateLeaf(key: string, value: unknown, rules: MerklePathRules): LeafValue {
  const kind = validateKey(key, rules);
  if (kind === 'index' && value === null) return null;
  if (kind === 'origin' && typeof value === 'string') return value;
  if (kind === 'live' && Array.isArray(value) && value.length === 2 && typeof value[0] === 'string' && value[1] !== null &&
    validEntry(value[1])) {
    checkedPath(value[0]);
    if (key === liveKey(pathStem(value[0], rules))) return value as [string, PackedEntry];
  }
  throw new Error('invalid leaf value');
}

export function pageReference(page: Page, hash: string): PageRef {
  if (isLeaf(page)) return { hash, level: 0, count: page.items.length,
    min: page.items[0]?.key ?? '', max: page.items.at(-1)?.key ?? '' };
  let count = 0;
  for (const child of page.items) count += child.count;
  if (!Number.isSafeInteger(count)) throw new Error('invalid subtree count');
  return { hash, level: page.level, count, min: page.items[0]!.min, max: page.items.at(-1)!.max };
}

export function encodePage(page: Page, rules: MerklePathRules, layout: MerklePageLayout): Buffer {
  const body = Buffer.allocUnsafe(pageSize(page));
  let at = headerSize;
  body.writeUInt32BE(magic + format, 0);
  body[4] = rules === 'exact-v1' ? 1 : 2;
  body[5] = isLeaf(page) ? 1 : 2;
  body.writeUInt16BE(page.level, 6);
  body.writeUInt32BE(page.items.length, 8);
  // Small pages share bytes across packing policies. An enlarged envelope is recorded only
  // where necessary, so a reader can validate the physical shape without knowing its producer.
  const slots = page.items.length > merklePageSlots ? layout.slots : merklePageSlots;
  const budget = body.length > merklePageBudget && page.items.length > (isLeaf(page) ? 1 : branchPackingFloor)
    ? layout.budget : merklePageBudget;
  body.writeUInt32BE(slots, 12);
  body.writeUInt32BE(budget === Infinity ? 0 : budget, 16);
  function text(value: string, encoding: BufferEncoding, size: number): void {
    body.writeUInt32BE(size, at);
    at += 4;
    if (size) at += body.write(value, at, size, encoding);
  }
  if (isLeaf(page)) {
    for (const item of page.items) {
      text(item.key, 'utf16le', item.key.length * 2);
      const value = item.value;
      if (value === null) text('', 'utf8', 0);
      else {
        const encoded = JSON.stringify(value);
        text(encoded, 'utf8', item.bytes - 8 - item.key.length * 2);
      }
    }
  } else {
    for (const child of page.items) {
      text(child.min, 'utf16le', child.min.length * 2);
      text(child.max, 'utf16le', child.max.length * 2);
      at += body.write(child.hash, at, 32, 'hex');
      body.writeBigUInt64BE(BigInt(child.count), at);
      at += 8;
    }
  }
  if (at !== body.length) throw new Error('invalid page byte count');
  return body;
}

export function decodePage(body: Buffer, rules: MerklePathRules): Page {
  if (body.length < headerSize || body.readUInt32BE(0) !== magic + format || body[4] !== (rules === 'exact-v1' ? 1 : 2)) {
    throw new Error('invalid page namespace');
  }
  const level = body.readUInt16BE(6), count = body.readUInt32BE(8);
  const slots = body.readUInt32BE(12), budget = body.readUInt32BE(16) || Infinity;
  checkPageLayout({ slots, budget });
  const requiresBudget = body.length > merklePageBudget && count > (level === 0 ? 1 : branchPackingFloor);
  if (body[5] !== (level === 0 ? 1 : 2) || count > slots || (level !== 0 && count === 0) ||
    (count <= merklePageSlots ? slots !== merklePageSlots : slots <= merklePageSlots) ||
    (requiresBudget ? budget < body.length : budget !== merklePageBudget)) throw new Error('invalid page shape');
  let at = headerSize, previous: string | undefined;
  function text(encoding: BufferEncoding): string {
    const length = body.readUInt32BE(at);
    at += 4;
    if (at + length > body.length || (encoding === 'utf16le' && length % 2)) throw new Error('truncated page field');
    const result = body.toString(encoding, at, at + length);
    if (encoding === 'utf8' && !body.subarray(at, at + length).equals(Buffer.from(result))) throw new Error('invalid UTF-8 page field');
    at += length;
    return result;
  }
  function ordered(min: string, max: string): void {
    if (!min || min > max || previous !== undefined && previous >= min) throw new Error('unordered page ranges');
    previous = max;
  }
  let page: Page;
  if (level === 0) {
    const items: LeafItem[] = [];
    for (let i = 0; i < count; i++) {
      const start = at, key = text('utf16le'), value = text('utf8');
      ordered(key, key);
      items.push({ key, value: validateLeaf(key, value ? json(value) : null, rules), bytes: at - start });
    }
    page = { level, items };
  } else {
    const items: PageRef[] = [];
    for (let i = 0; i < count; i++) {
      const min = text('utf16le'), max = text('utf16le');
      ordered(min, max);
      validateKey(min, rules);
      if (max !== min) validateKey(max, rules);
      const hash = body.toString('hex', at, at + 32);
      at += 32;
      const count = Number(body.readBigUInt64BE(at));
      at += 8;
      if (!hashPattern.test(hash) || !Number.isSafeInteger(count) || count < 1 || (count === 1) !== (min === max) ||
        count > maxPageSlots ** level) {
        throw new Error('invalid child reference');
      }
      items.push({ level: level - 1, min, max, hash, count });
    }
    page = { level, items };
  }
  if (at !== body.length) throw new Error('unexpected page bytes');
  return page;
}
