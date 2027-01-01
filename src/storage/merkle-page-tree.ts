import type { Database } from 'bun:sqlite';
import { cacheStorageRead, storageReadScope } from './storage-read-cache.ts';
import { corrupt, hashPattern } from './version-record.ts';
import { branchItemSize, branchPackingFloor, checkPageLayout, decodePage, defaultPageLayout, encodePage, isLeaf, isRef, liveSpace, merklePathRules,
  pageDigest, pageHeaderSize, pageReference, pageSize, sameRef, type LeafItem, type MerklePageLayout, type MerklePathRules,
  type Node, type Page, type PageRef,
} from './merkle-page-codec.ts';

export const merklePageTable = 'workspace_merkle_pages';
export function initializeMerklePages(db: Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS ${merklePageTable} (
    digest TEXT PRIMARY KEY, body BLOB NOT NULL
  ) WITHOUT ROWID`);
}

export interface MerklePageDiagnostics {
  pagesRead: number;
  pagesVerified: number;
  pagesWritten: number;
  bytesRead: number;
  bytesWritten: number;
  pagesSkipped: number;
}
export const merklePageDiagnostics = (): MerklePageDiagnostics =>
  ({ pagesRead: 0, pagesVerified: 0, pagesWritten: 0, bytesRead: 0, bytesWritten: 0, pagesSkipped: 0 });
export interface MerklePageOptions {
  revision?: string;
  rules?: MerklePathRules;
  signal?: AbortSignal;
  diagnostics?: MerklePageDiagnostics;
  onStoredPage?: (digest: string) => void;
  /** Physical writer packing for controlled measurements; readers use each page's envelope. */
  layout?: MerklePageLayout;
}

type LeafPage = { level: 0; items: LeafItem[] };
type BranchPage = { level: number; items: PageRef[] };
export type Mutation = { key: string; item: LeafItem | null };
export type ItemDiff = { before: LeafItem | null; after: LeafItem | null };
type Loaded = { page: Page; ref: PageRef };
const leafWeight = (item: LeafItem) => 96 + item.bytes * 2;
const branchWeight = (ref: PageRef) => 160 + 2 * (ref.min.length + ref.max.length);

class Head<T> {
  private current: IteratorResult<T>;
  constructor(private readonly source: Iterator<T>) { this.current = source.next(); }
  get value(): T | undefined { return this.current.done ? undefined : this.current.value; }
  shift(): T {
    const value = this.current.value as T;
    this.current = this.source.next();
    return value;
  }
  close(): void { this.source.return?.(); }
}

function* groups<T>(items: Iterable<T>, width: (item: T) => number, minimum: number, layout: MerklePageLayout): IterableIterator<T[]> {
  let group: T[] = [], size = pageHeaderSize;
  for (const item of items) {
    const bytes = width(item);
    if (group.length === layout.slots || group.length >= minimum && size + bytes > layout.budget) {
      yield group;
      group = [];
      size = pageHeaderSize;
    }
    group.push(item);
    size += bytes;
  }
  if (group.length) yield group;
}

const itemWidth = (item: LeafItem) => item.bytes;

function fit<T>(items: T[], width: (item: T) => number, minimum: number, layout: MerklePageLayout): T[][] | undefined {
  const sizes = items.map(width);
  const total = sizes.reduce((n, size) => n + size, 0);
  const fits = (n: number, bytes: number) => n <= layout.slots && (n <= minimum || bytes + pageHeaderSize <= layout.budget);
  if (fits(items.length, total)) return [items];
  let bytes = 0, split = 0, best = Infinity;
  for (let i = 1; i < items.length; i++) {
    bytes += sizes[i - 1]!;
    if (fits(i, bytes) && fits(items.length - i, total - bytes)) {
      const short = Math.max(0, minimum - Math.min(i, items.length - i));
      const score = short * total + Math.abs(bytes * 2 - total);
      if (score < best) { best = score; split = i; }
    }
  }
  // A shared sibling from a wider layout can be too large to rebalance under this policy.
  if (split) return [items.slice(0, split), items.slice(split)];
}

function sameValue(a: LeafItem, b: LeafItem): boolean {
  if (a.value === b.value) return true;
  if (!Array.isArray(a.value) || !Array.isArray(b.value) || a.value[0] !== b.value[0]) return false;
  const v = a.value[1], w = b.value[1];
  return v[0] === w[0] && v[1] === w[1] && v[2] === w[2] && v[3] === w[3] && v[4] === w[4];
}

function lowest<T>(items: readonly T[], key: string, get: (item: T) => string, strict = false): number {
  let low = 0, high = items.length;
  while (low < high) {
    const mid = (low + high) >>> 1, bound = get(items[mid]!);
    if (bound < key || strict && bound === key) low = mid + 1;
    else high = mid;
  }
  return low;
}
const itemKey = (item: LeafItem) => item.key;
const childMax = (ref: PageRef) => ref.max;

/** A resumable frontier over a fixed root; SQLite never has an open statement between pages. */
export class PageWalk {
  private readonly pending: (LeafItem | PageRef)[];
  constructor(private readonly tree: PageTree, readonly root: Loaded, private readonly high?: string) { this.pending = [root.ref]; }

  head(low = ''): LeafItem | PageRef | undefined {
    for (;;) {
      const item = this.pending.at(-1);
      if (!item) return;
      const min = 'hash' in item ? item.min : item.key;
      if (this.high !== undefined && min >= this.high) {
        this.pending.length = 0;
        return;
      }
      const max = 'hash' in item ? item.max : item.key;
      if (max >= low) return item;
      this.pending.pop();
    }
  }

  advance(): void { this.pending.pop(); }

  descend(ref: PageRef, low: string): void {
    this.pending.pop();
    const page = ref === this.root.ref ? this.root.page : this.tree.read(ref.hash, ref).page;
    if (isLeaf(page)) {
      const start = lowest(page.items, low, itemKey);
      for (let i = page.items.length - 1; i >= start; i--) this.pending.push(page.items[i]!);
    } else {
      const start = lowest(page.items, low, childMax);
      for (let i = page.items.length - 1; i >= start; i--) this.pending.push(page.items[i]!);
    }
  }

  seek(low: string, exact = false): LeafItem | undefined {
    for (let item = this.head(low); item; item = this.head(low)) {
      if (!('hash' in item)) return !exact || item.key === low ? item : undefined;
      if (exact && item.min > low) return;
      this.descend(item, low);
    }
  }
}

export class PageTree {
  readonly rules: MerklePathRules;
  private readonly diagnostics?: MerklePageDiagnostics;
  private readonly layout: MerklePageLayout;
  constructor(private readonly db: Database, private readonly options: MerklePageOptions) {
    this.rules = options.rules ?? merklePathRules;
    this.diagnostics = options.diagnostics;
    this.layout = options.layout ? { ...options.layout } : defaultPageLayout;
    checkPageLayout(this.layout);
  }

  read(hash: string, expected?: PageRef): Loaded {
    this.options.signal?.throwIfAborted();
    if (!hashPattern.test(hash)) throw this.failure('invalid Merkle page reference');
    const scope = storageReadScope(this.db);
    const loaded = cacheStorageRead(scope, 'merkle-page', [this.rules, hash], () => {
      const row = this.db.query<{ body: Uint8Array }, [string]>(`SELECT body FROM ${merklePageTable} WHERE digest=?`).get(hash);
      if (!row) throw this.failure(`missing Merkle page ${hash}`);
      const bytes = row.body;
      if (!(bytes instanceof Uint8Array)) throw this.failure(`invalid Merkle page body ${hash}`);
      if (this.diagnostics) { this.diagnostics.pagesRead++; this.diagnostics.bytesRead += bytes.byteLength; }
      if (pageDigest(bytes) !== hash) throw this.failure(`Merkle page digest differs at ${hash}`);
      try {
        const page = decodePage(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), this.rules);
        const ref = pageReference(page, hash);
        const result = { page, ref };
        if (this.diagnostics) this.diagnostics.pagesVerified++;
        if (scope) {
          // Cached records are shared by walks and point queries; freeze them without copying.
          if (isLeaf(page)) {
            for (const item of page.items) {
              if (Array.isArray(item.value)) {
                Object.freeze(item.value[1]);
                Object.freeze(item.value);
              }
              Object.freeze(item);
            }
          } else {
            for (const child of page.items) Object.freeze(child);
          }
          Object.freeze(page.items);
          Object.freeze(page);
          Object.freeze(ref);
          Object.freeze(result);
        }
        return result;
      } catch (error) {
        throw this.failure(`invalid Merkle page ${hash}: ${(error as Error).message}`);
      }
    }, ({ page, ref }) => ({ kind: 'metadata', weight: branchWeight(ref) + (isLeaf(page)
      ? page.items.reduce((n, item) => n + leafWeight(item), 0) : page.items.reduce((n, child) => n + branchWeight(child), 0)) }));
    if (expected && !sameRef(loaded.ref, expected)) throw this.failure(`Merkle child metadata differs at ${hash}`);
    return loaded;
  }

  private failure(reason: string): Error { return corrupt(this.options.revision ?? 'Merkle root', reason); }

  private store(node: Node): PageRef {
    this.options.signal?.throwIfAborted();
    if (isRef(node)) return node;
    const bytes = encodePage(node, this.rules, this.layout), hash = pageDigest(bytes);
    const { changes } = this.db.query(`INSERT INTO ${merklePageTable}(digest,body) VALUES (?,?) ON CONFLICT(digest) DO NOTHING`).run(hash, bytes);
    if (changes) {
      if (this.diagnostics) { this.diagnostics.pagesWritten++; this.diagnostics.bytesWritten += bytes.byteLength; }
    } else {
      // A pre-existing row is not trusted just because its primary key matches.
      const existing = this.db.query<{ body: Uint8Array }, [string]>(`SELECT body FROM ${merklePageTable} WHERE digest=?`).get(hash);
      if (!existing || !(existing.body instanceof Uint8Array) || !bytes.equals(existing.body)) {
        throw this.failure(`conflicting stored Merkle page ${hash}`);
      }
    }
    this.options.onStoredPage?.(hash);
    return pageReference(node, hash);
  }

  walk(root: string, high?: string, loaded?: Loaded): PageWalk { return new PageWalk(this, loaded ?? this.read(root), high); }

  point(root: string, key: string): LeafItem | undefined {
    let { page } = this.read(root);
    while (!isLeaf(page)) {
      const child = page.items[lowest(page.items, key, childMax)];
      if (!child || key < child.min) return;
      page = this.read(child.hash, child).page;
    }
    const item = page.items[lowest(page.items, key, itemKey)];
    if (item?.key === key) return item;
  }

  *range(root: string, low = '', high?: string, loaded?: Loaded): IterableIterator<LeafItem> {
    const cursor = this.walk(root, high, loaded);
    for (let item = cursor.seek(low); item; item = cursor.seek(low)) {
      yield item;
      cursor.advance();
    }
  }

  *diff(before: string, after: string, low: string, high?: string): IterableIterator<ItemDiff> {
    const left = this.walk(before, high), right = this.walk(after, high, before === after ? left.root : undefined);
    for (;;) {
      const a = left.head(low), b = right.head(low);
      if (!a && !b) return;
      const ar = a && 'hash' in a ? a : undefined, br = b && 'hash' in b ? b : undefined;
      if (ar && br && ar.hash === br.hash) {
        if (!sameRef(ar, br)) throw this.failure(`inconsistent shared Merkle reference ${ar.hash}`);
        if (this.diagnostics) this.diagnostics.pagesSkipped++;
        left.advance();
        right.advance();
        continue;
      }
      const ak = ar ? ar.min : (a as LeafItem | undefined)?.key;
      const bk = br ? br.min : (b as LeafItem | undefined)?.key;
      if (ar && (bk === undefined || ar.min <= bk || br && ar.min <= br.max)) {
        if (br && ar.min > br.min) right.descend(br, low);
        else if (br && ar.min === br.min && (ar.max < br.max || ar.max === br.max && ar.level < br.level)) right.descend(br, low);
        else left.descend(ar, low);
        continue;
      }
      if (br && (ak === undefined || br.min <= ak)) { right.descend(br, low); continue; }
      if (!b || a && ak! < bk!) {
        left.advance();
        yield { before: a as LeafItem, after: null };
      } else if (!a || bk! < ak!) {
        right.advance();
        yield { before: null, after: b as LeafItem };
      } else {
        left.advance();
        right.advance();
        if (!sameValue(a as LeafItem, b as LeafItem)) yield { before: a as LeafItem, after: b as LeafItem };
      }
    }
  }

  build(items: Iterable<LeafItem>): string {
    const nodes = this.leaves(items);
    return this.finish(nodes);
  }

  edit(root: string, mutations: Iterable<Mutation>, loaded?: Loaded): string {
    const head = new Head(mutations[Symbol.iterator]());
    try {
      const { ref, page } = loaded ?? this.read(root);
      if (!head.value) return root;
      return this.finish(this.rewrite(ref, undefined, head, page), ref);
    } finally { head.close(); }
  }

  private *leaves(items: Iterable<LeafItem>): IterableIterator<LeafPage> {
    for (const group of groups(items, itemWidth, 1, this.layout)) yield { level: 0, items: group };
  }

  // On multi-page builds keep lookup data separate from listing/identity keys. Otherwise
  // inserting an early name also copies the last live paths via the first listing page.
  private *separateIndexes(nodes: Iterable<Node>): IterableIterator<Node> {
    for (const node of nodes) {
      if (!isRef(node) && isLeaf(node) && node.items[0]!.key[0] === liveSpace && node.items.at(-1)!.key[0] !== liveSpace) {
        const split = node.items.findIndex(item => item.key[0] !== liveSpace);
        yield { level: 0, items: node.items.splice(0, split) };
      }
      yield node;
    }
  }

  private *branches(nodes: Iterable<Node>, level: number): IterableIterator<BranchPage> {
    const storage = this;
    function* refs() { for (const node of nodes) yield storage.store(node); }
    for (const group of groups(refs(), branchItemSize, branchPackingFloor, this.layout)) yield { level, items: group };
  }

  private *rebalance(nodes: Iterable<Node>): IterableIterator<Node> {
    let pending: Node | undefined;
    const short = (node: Node) => !isRef(node) && (node.items.length < (isLeaf(node) ? 1 : 2) ||
      node.items.length < this.layout.slots / 3 && pageSize(node) < this.layout.budget / 3);
    for (const next of nodes) {
      if (!pending) { pending = next; continue; }
      // Do not borrow from an unchanged neighboring index to fill a short leaf. Two
      // rewritten leaves may still collapse into one when a small tree shrinks.
      if ((!short(pending) && !short(next)) ||
          (isRef(pending) && !isRef(next) && isLeaf(next) && pending.max[0] !== next.items[0]!.key[0]) ||
          (isRef(next) && !isRef(pending) && isLeaf(pending) && next.min[0] !== pending.items.at(-1)!.key[0])) {
        yield pending;
        pending = next;
        continue;
      }
      const a = isRef(pending) ? this.read(pending.hash, pending).page : pending;
      const b = isRef(next) ? this.read(next.hash, next).page : next;
      let parts: Page[] | undefined;
      if (isLeaf(a) && isLeaf(b)) parts = fit(a.items.concat(b.items), itemWidth, 1, this.layout)?.map(items => ({ level: 0, items }));
      else if (!isLeaf(a) && !isLeaf(b)) parts = fit(a.items.concat(b.items), branchItemSize, branchPackingFloor, this.layout)
        ?.map(items => ({ level: a.level, items }));
      else throw this.failure('unexpected Merkle sibling level');
      if (!parts) { yield pending; pending = next; continue; }
      const left = parts[0]!;
      if (parts.length === 2) {
        yield left.items.length === a.items.length ? pending : left;
        const right = parts[1]!;
        pending = right.items.length === b.items.length ? next : right;
      } else pending = left;
    }
    if (pending) yield pending;
  }

  private *rewrite(ref: PageRef, high: string | undefined, head: Head<Mutation>, loaded?: Page): IterableIterator<Node> {
    if (!head.value || high !== undefined && head.value.key >= high) { yield ref; return; }
    const page = loaded ?? this.read(ref.hash, ref).page;
    let next: IterableIterator<Page>;
    if (isLeaf(page)) {
      const items = page.items;
      function* merge(): IterableIterator<LeafItem> {
        let at = 0;
        while (at < items.length || head.value && (high === undefined || head.value.key < high)) {
          const old = items[at], edit = head.value;
          if (old && (!edit || old.key < edit.key || high !== undefined && edit.key >= high)) { yield old; at++; }
          else if (edit && (high === undefined || edit.key < high)) {
            head.shift();
            if (old?.key === edit.key) at++;
            if (edit.item) yield old?.key === edit.key && sameValue(old, edit.item) ? old : edit.item;
          }
        }
      }
      next = this.leaves(merge());
    } else {
      const storage = this, items = page.items;
      function* children() {
        for (let i = 0; i < items.length; i++) {
          const child = items[i]!, next = items[i + 1]?.min;
          // The first key of an index can move earlier without belonging to the preceding namespace.
          const boundary = next && child.max[0] !== next[0] ? next[0] : next;
          yield* storage.rewrite(child, boundary ?? high, head);
        }
      }
      next = this.branches(this.rebalance(children()), page.level);
    }
    try {
      const first = next.next();
      if (first.done) return;
      const second = next.next();
      if (second.done) {
        const items = first.value.items;
        if (items.length === page.items.length && items.every((item, i) => {
          const old = page.items[i]!;
          return item === old || 'hash' in item && 'hash' in old && item.hash === old.hash;
        })) yield ref;
        else yield first.value;
      } else {
        yield first.value;
        yield second.value;
        yield* next;
      }
    } finally { next.return?.(); }
  }

  private finish(input: IterableIterator<Node>, original?: PageRef): string {
    let nodes = input;
    try {
      for (;;) {
        const first = nodes.next();
        if (first.done) return this.store({ level: 0, items: [] }).hash;
        const second = nodes.next();
        if (second.done) {
          let root = first.value;
          if (root === original) return original.hash;
          while (root.level > 0) {
            const page = isRef(root) ? this.read(root.hash, root).page : root;
            if (isLeaf(page) || page.items.length !== 1) break;
            root = page.items[0]!;
          }
          return this.store(root).hash;
        }
        const tail = nodes;
        function* layer() {
          try {
            yield first.value as Node;
            yield second.value as Node;
            yield* tail;
          } finally { tail.return?.(); }
        }
        const balanced = this.rebalance(layer());
        nodes = this.branches(!original && first.value.level === 0 ? this.separateIndexes(balanced) : balanced, first.value.level + 1);
      }
    } finally { nodes.return?.(); }
  }
}
