import type { Database } from 'bun:sqlite';
import type { TreeEntry } from '../collaboration/contribution-replay.ts';
import { afterPrefix, bytesKey, compare, descendantsStart, directoryKey, directoryLiveKey, directoryPrefix, foldPath,
  identityKey, identityLiveKey, identityPrefix, isLeaf, keyBytes, leafItem, liveKey, liveSpace, merklePathRules, originKey,
  pathStem, type LeafItem, type LiveValue, type MerklePathRules, type PageRef,
} from './merkle-page-codec.ts';
import { PageTree, type MerklePageOptions, type Mutation, type PageWalk } from './merkle-page-tree.ts';
import { checkedPath, corrupt, decode, validEntry, type PackedEntry } from './version-record.ts';

export { merklePageBudget, merklePageSlots, merklePathRules, type MerklePageLayout, type MerklePathRules } from './merkle-page-codec.ts';
export { initializeMerklePages, merklePageDiagnostics, merklePageTable, type MerklePageDiagnostics, type MerklePageOptions } from './merkle-page-tree.ts';

export interface MerkleRow { path: string; entry: PackedEntry | null; origin: string | null; }
export interface MerkleEdit { path: string; entry?: PackedEntry | null; origin?: string | null; }
export interface MerkleDifference { before: MerkleRow | null; after: MerkleRow | null; }
export interface MerkleRange { prefix?: string; after?: string; limit?: number; }
export interface MerkleVisitor { markPage(digest: string): boolean | void; markObject(object: string, size: number): void; }

export function compareMerklePaths(a: string, b: string, rules: MerklePathRules = merklePathRules): number {
  return compare(pathStem(a, rules), pathStem(b, rules)) || compare(a, b);
}

let sortId = 0;
const sortItems = 256;
const sortBytes = 512 * 1024;

/** Sparse edits sort in memory. Broader inputs spill to an ordered SQLite temp cursor, not a tree-sized JS map. */
class PageSort<T> {
  private readonly pending: { key: string; value: T }[] = [];
  private bytes = 0;
  private temp?: { name: string; insert: (key: string, value: T) => void; close: () => void };
  constructor(private readonly db: Database) {}

  add(key: string, value: T, bytes: number): void {
    if (!this.temp && (this.pending.length >= sortItems || this.bytes + bytes > sortBytes)) {
      const name = `merkle_sort_${++sortId}`;
      this.db.exec(`CREATE TEMP TABLE ${name} (
        key BLOB NOT NULL, position INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY(key,position)
      ) WITHOUT ROWID`);
      const statement = this.db.prepare(`INSERT INTO temp.${name}(key,position,value) VALUES (?,?,?)`);
      let position = 0;
      this.temp = { name, insert: (key, value) => { statement.run(keyBytes(key), position++, JSON.stringify(value)); }, close: () => statement.finalize() };
      for (const item of this.pending) this.temp.insert(item.key, item.value);
      this.pending.length = 0;
    }
    if (this.temp) this.temp.insert(key, value);
    else {
      this.bytes += bytes;
      this.pending.push({ key, value });
    }
  }

  *rows(): IterableIterator<{ key: string; value: T }> {
    if (!this.temp) {
      this.pending.sort((a, b) => compare(a.key, b.key));
      yield* this.pending;
      return;
    }
    const statement = this.db.prepare<{ key: Uint8Array; value: string }, []>(
      `SELECT key,value FROM temp.${this.temp.name} ORDER BY key,position`);
    try {
      for (const { key, value } of statement.iterate()) yield { key: bytesKey(key), value: JSON.parse(value) as T };
    } finally { statement.finalize(); }
  }

  close(): void {
    if (this.temp) {
      this.temp.close();
      this.db.exec(`DROP TABLE temp.${this.temp.name}`);
    }
  }
}

const originsPath = (key: string) => key.slice(key.indexOf('\x01') + 1);
const stemOf = (key: string) => key.endsWith('\0\0') ? key.slice(0, -1) : key.slice(0, key.indexOf('\x01'));
const unpack = (item: LeafItem | undefined) => item?.value as LiveValue | undefined;
const liveRow = (live: LiveValue, origin: string | null): MerkleRow => ({ path: live[0], entry: [...live[1]], origin });
const withOrigin = (path: string, origin: string | null, live: LiveValue | undefined) =>
  live?.[0] === path ? liveRow(live, origin) : origin === null ? null : { path, entry: null, origin };

function bounds(prefix: string | undefined, rules: MerklePathRules): [string, string] {
  if (!prefix) return [liveSpace, String.fromCharCode(liveSpace.charCodeAt(0) + 1)];
  checkedPath(prefix);
  const key = pathStem(prefix, rules);
  return [key, afterPrefix(key)];
}

export class MerklePages {
  private readonly tree: PageTree;
  readonly rules: MerklePathRules;
  constructor(private readonly db: Database, private readonly options: MerklePageOptions = {}) {
    this.tree = new PageTree(db, options);
    this.rules = this.tree.rules;
  }

  private write<T>(fn: () => T): T { return this.db.inTransaction ? fn() : this.db.transaction(fn).immediate(); }

  assertRoot(root: string): void { this.tree.read(root); }

  build(rows: Iterable<MerkleRow>): string {
    return this.write(() => {
      const sort = new PageSort<LeafItem['value']>(this.db);
      const add = (key: string, value: LeafItem['value']) => {
        const item = leafItem(key, value);
        sort.add(key, value, item.bytes);
      };
      try {
        for (const row of rows) {
          const { path, entry, origin } = row;
          const stem = this.rowStem(row);
          if (entry) {
            add(liveKey(stem), [path, [...entry]]);
            add(directoryKey(stem), null);
            if (entry[3] !== null) add(identityKey(entry[3], stem), null);
          }
          if (origin !== null) add(originKey(stem, path), origin);
        }
        function* items() {
          let previous: string | undefined;
          for (const { key, value } of sort.rows()) {
            if (key === previous) throw new Error('Duplicate Merkle key in initial image');
            previous = key;
            yield leafItem(key, value);
          }
        }
        return this.tree.build(items());
      } finally { sort.close(); }
    });
  }

  /** Feed the primary map directly into the bulk loader. Only differently ordered indexes
   * (and origin spellings that precede their live spelling) need sorting. */
  buildSorted(rows: Iterable<MerkleRow>): string {
    return this.write(() => this.tree.build(this.sortedItems(rows)));
  }

  private rowStem({ path, entry, origin }: MerkleRow): string {
    this.options.signal?.throwIfAborted();
    checkedPath(path);
    if (!validEntry(entry) || origin !== null && typeof origin !== 'string' || entry === null && origin === null) {
      throw new Error(`Invalid Merkle row ${path}`);
    }
    return pathStem(path, this.rules);
  }

  private *sortedItems(rows: Iterable<MerkleRow>): IterableIterator<LeafItem> {
    const indexes = new PageSort<null>(this.db);
    let origins: PageSort<string> | undefined, first: LeafItem | undefined;
    let previous: string | undefined, stem = '', live = false;
    function* finishOrigins() {
      try {
        if (first) yield first;
        if (origins) for (const { key, value } of origins.rows()) yield leafItem(key, value);
      } finally {
        first = undefined;
        origins?.close();
        origins = undefined;
      }
    }
    try {
      for (const row of rows) {
        const { path, entry, origin } = row;
        const nextStem = this.rowStem(row), raw = originKey(nextStem, path);
        if (previous !== undefined && previous >= raw) throw new Error(`Unordered Merkle rows at ${path}`);
        previous = raw;
        if (stem !== nextStem) {
          if (first) yield* finishOrigins();
          stem = nextStem;
          live = false;
        }
        if (entry) {
          if (live) throw new Error(`Duplicate live Merkle spelling at ${path}`);
          live = true;
          const directory = directoryKey(stem);
          indexes.add(directory, null, directory.length * 2);
          if (entry[3] !== null) {
            const identity = identityKey(entry[3], stem);
            indexes.add(identity, null, identity.length * 2);
          }
          yield leafItem(liveKey(stem), [path, [...entry]]);
          if (first) yield* finishOrigins();
        }
        if (origin !== null) {
          const item = leafItem(raw, origin);
          if (live) yield item;
          else if (!first) first = item;
          else {
            origins ??= new PageSort<string>(this.db);
            origins.add(raw, origin, item.bytes);
          }
        }
      }
      if (first) yield* finishOrigins();
      for (const { key } of indexes.rows()) yield leafItem(key, null);
    } finally {
      origins?.close();
      indexes.close();
    }
  }

  entry(root: string, path: string): TreeEntry | undefined {
    checkedPath(path);
    const live = unpack(this.tree.point(root, liveKey(pathStem(path, this.rules))));
    if (live) return decode(live[0], live[1]);
  }

  origin(root: string, path: string): string | null {
    checkedPath(path);
    const value = this.tree.point(root, originKey(pathStem(path, this.rules), path))?.value;
    return typeof value === 'string' ? value : null;
  }

  rows(root: string, prefix?: string): IterableIterator<MerkleRow> {
    return this.range(root, { prefix });
  }

  *range(root: string, { prefix, after, limit = Infinity }: MerkleRange = {}): IterableIterator<MerkleRow> {
    let [low, high] = bounds(prefix, this.rules);
    if (after !== undefined) checkedPath(after);
    if (limit !== Infinity && (!Number.isSafeInteger(limit) || limit < 0)) throw new Error('Invalid Merkle range limit');
    if (!limit) return;
    let cursor: PageWalk | undefined, live: LiveValue | undefined, stem = '';
    if (after !== undefined) {
      const start = pathStem(after, this.rules);
      if (start >= high) return;
      if (start >= low) {
        cursor = this.tree.walk(root, high);
        stem = start;
        if (this.rules === 'ascii-fold-v1') {
          // The live record sorts before all physical origin keys; restore it only if its
          // raw spelling is still beyond the cursor in logical order.
          const value = unpack(cursor.seek(liveKey(stem), true));
          if (value && value[0] > after) live = value;
        }
        low = originKey(stem, after) + '\0';
      }
    }
    cursor ??= this.tree.walk(root, high);
    let emitted = 0;
    for (const row of this.scan(cursor, low, stem, live)) {
      yield row;
      if (++emitted === limit) return;
    }
  }

  private *scan(cursor: PageWalk, low: string, stem: string, live: LiveValue | undefined): IterableIterator<MerkleRow> {
    for (let item = cursor.seek(low); item; item = cursor.seek(low)) {
      cursor.advance();
      const nextStem = stemOf(item.key);
      if (nextStem !== stem) {
        if (live) yield liveRow(live, null);
        live = undefined;
        stem = nextStem;
      }
      if (typeof item.value !== 'string') { live = item.value as LiveValue; continue; }
      const path = originsPath(item.key);
      if (live && live[0] < path) { yield liveRow(live, null); live = undefined; }
      yield withOrigin(path, item.value, live)!;
      if (live?.[0] === path) live = undefined;
    }
    if (live) yield liveRow(live, null);
  }

  children(root: string, directory: string, after?: string, limit = Infinity): TreeEntry[] {
    if (directory) checkedPath(directory);
    if (after !== undefined) checkedPath(after);
    if (limit !== Infinity && (!Number.isSafeInteger(limit) || limit < 0)) throw new Error('Invalid Merkle directory limit');
    if (limit === 0) return [];
    const prefix = directoryPrefix(directory, this.rules);
    const low = after === undefined ? prefix : prefix + foldPath(after.slice(after.lastIndexOf('/') + 1), this.rules) + '\0';
    return [...this.indexEntries(root, low, afterPrefix(prefix), key => directoryLiveKey(prefix, key), limit)];
  }

  identity(root: string, fileId: string): IterableIterator<TreeEntry> {
    const prefix = identityPrefix(fileId);
    return this.indexEntries(root, prefix, afterPrefix(prefix), key => identityLiveKey(prefix, key), Infinity, fileId);
  }

  private *indexEntries(root: string, low: string, high: string, liveKeyOf: (key: string) => string, limit: number,
    fileId?: string): IterableIterator<TreeEntry> {
    const live = this.tree.walk(root);
    let count = 0;
    for (const item of this.tree.range(root, low, high, live.root)) {
      const record = live.seek(liveKeyOf(item.key), true);
      if (!record) throw this.failure('dangling Merkle secondary entry');
      const [path, entry] = unpack(record)!;
      if (fileId !== undefined && entry[3] !== fileId) throw this.failure('Merkle identity index differs');
      yield decode(path, entry);
      if (++count === limit) return;
    }
  }

  edit(root: string, edits: Iterable<MerkleEdit>, reset: readonly string[] = []): string {
    return this.write(() => {
      const sort = new PageSort<MerkleEdit>(this.db);
      try {
        for (const edit of edits) {
          this.options.signal?.throwIfAborted();
          checkedPath(edit.path);
          const key = originKey(pathStem(edit.path, this.rules), edit.path);
          const { path, entry, origin } = edit;
          sort.add(key, { path, entry: entry ? [...entry] : entry, origin }, key.length * 2 + Buffer.byteLength(JSON.stringify(edit)));
        }
        function* ordered() { for (const row of sort.rows()) yield row.value; }
        return this.editRows(root, ordered(), reset);
      } finally { sort.close(); }
    });
  }

  editSorted(root: string, edits: Iterable<MerkleEdit>, reset: readonly string[] = []): string {
    function* owned() {
      for (const { path, entry, origin } of edits) yield { path, entry: entry ? [...entry] as PackedEntry : entry, origin };
    }
    return this.write(() => this.editRows(root, owned(), reset));
  }

  private *resets(root: string, reset: readonly string[]): IterableIterator<MerkleEdit> {
    const ranges = reset.map(prefix => {
      if (prefix) checkedPath(prefix);
      return prefix ? pathStem(prefix, this.rules) : '';
    }).sort(compare);
    let covered: string | undefined;
    for (const stem of ranges) {
      if (covered !== undefined && stem.startsWith(covered)) continue;
      covered = stem;
      const [low, high] = stem ? [descendantsStart(stem), afterPrefix(stem)] : bounds(undefined, this.rules);
      for (const item of this.tree.range(root, low, high)) {
        if (Array.isArray(item.value)) yield { path: item.value[0], entry: null };
      }
    }
  }

  private *orderedEdits(root: string, edits: Iterable<MerkleEdit>, reset: readonly string[]): IterableIterator<MerkleEdit> {
    const resets = this.resets(root, reset);
    let removal = resets.next(), pending: MerkleEdit | undefined;
    const flush = function* (edit: MerkleEdit, rules: MerklePathRules) {
      while (!removal.done && compareMerklePaths(removal.value.path, edit.path, rules) < 0) {
        yield removal.value;
        removal = resets.next();
      }
      if (!removal.done && removal.value.path === edit.path) {
        if (edit.entry === undefined) edit = { ...edit, entry: null };
        removal = resets.next();
      }
      yield edit;
    };
    try {
      for (const edit of edits) {
        this.options.signal?.throwIfAborted();
        const { path, entry, origin } = edit;
        checkedPath(path);
        if (entry !== undefined && !validEntry(entry) || origin !== undefined && origin !== null && typeof origin !== 'string') {
          throw new Error(`Invalid Merkle edit ${path}`);
        }
        if (pending) {
          const order = compareMerklePaths(pending.path, edit.path, this.rules);
          if (order > 0) throw new Error(`Unordered Merkle edits at ${edit.path}`);
          if (order === 0) {
            pending = { ...pending, ...(edit.entry !== undefined && { entry: edit.entry }), ...(edit.origin !== undefined && { origin: edit.origin }) };
            continue;
          }
          yield* flush(pending, this.rules);
        }
        pending = edit;
      }
      if (pending) yield* flush(pending, this.rules);
      while (!removal.done) { yield removal.value; removal = resets.next(); }
    } finally { resets.return?.(); }
  }

  private editRows(root: string, edits: Iterable<MerkleEdit>, reset: readonly string[]): string {
    const sort = new PageSort<Mutation['item']>(this.db);
    const put = (key: string, value: LeafItem['value'] | undefined) => {
      const item = value === undefined ? null : leafItem(key, value);
      sort.add(key, item, item?.bytes ?? key.length * 2);
    };
    let stem = '', old: LiveValue | undefined, next: LiveValue | undefined;
    let looked = false, retired = false;
    const current = this.tree.walk(root);
    const flush = () => {
      if (!next && !retired) return;
      if (old && next && old[0] !== next[0] && !retired) throw new Error(`Duplicate live Merkle spelling at ${next[0]}`);
      put(liveKey(stem), next);
      if (!!old !== !!next) put(directoryKey(stem), next ? null : undefined);
      const oldID = old?.[1][3] ?? null, newID = next?.[1][3] ?? null;
      if (oldID !== newID) {
        if (oldID !== null) put(identityKey(oldID, stem), undefined);
        if (newID !== null) put(identityKey(newID, stem), null);
      }
    };
    try {
      for (const { path, entry, origin } of this.orderedEdits(root, edits, reset)) {
        const key = pathStem(path, this.rules);
        if (key !== stem) {
          flush();
          stem = key;
          old = next = undefined;
          looked = retired = false;
        }
        if (origin !== undefined) put(originKey(stem, path), origin ?? undefined);
        if (entry === undefined) continue;
        if (!looked) {
          old = unpack(current.seek(liveKey(stem), true));
          looked = true;
        }
        if (entry === null) retired ||= old?.[0] === path;
        else {
          if (next) throw new Error(`Duplicate live Merkle spelling at ${path}`);
          next = [path, entry];
        }
      }
      flush();
      function* mutations() {
        for (const { key, value } of sort.rows()) yield { key, item: value };
      }
      return this.tree.edit(root, mutations(), current.root);
    } finally { sort.close(); }
  }

  *diff(before: string, after: string, prefix?: string): IterableIterator<MerkleDifference> {
    const [low, high] = bounds(prefix, this.rules);
    let stem = '', a: LiveValue | undefined, b: LiveValue | undefined, liveChanged = false;
    let pending: string[] = [], witness: PageWalk | undefined;
    const pair = (path: string, originBefore: string | null, originAfter: string | null): MerkleDifference => ({
      before: withOrigin(path, originBefore, a), after: withOrigin(path, originAfter, b),
    });
    const unchanged = (key: string) => {
      witness ??= this.tree.walk(before, high);
      return witness.seek(key, true);
    };
    function* remaining(until?: string) {
      while (pending.length && (until === undefined || pending[0]! < until)) {
        const path = pending.shift()!;
        const value = unchanged(originKey(stem, path))?.value;
        const origin = typeof value === 'string' ? value : null;
        yield pair(path, origin, origin);
      }
    }
    for (const change of this.tree.diff(before, after, low, high)) {
      const key = (change.before ?? change.after)!.key, nextStem = stemOf(key);
      if (nextStem !== stem) {
        yield* remaining();
        stem = nextStem;
        a = b = undefined;
        liveChanged = false;
      }
      if (key === liveKey(stem)) {
        a = unpack(change.before ?? undefined);
        b = unpack(change.after ?? undefined);
        pending = a && b && a[0] !== b[0] ? [a[0], b[0]].sort(compare) : [(a ?? b)![0]];
        liveChanged = true;
      } else {
        const path = originsPath(key);
        if (!liveChanged) {
          a = b = unpack(unchanged(liveKey(stem)));
          liveChanged = true;
        }
        yield* remaining(path);
        if (pending[0] === path) pending.shift();
        const prior = change.before?.value, current = change.after?.value;
        yield pair(path, typeof prior === 'string' ? prior : null, typeof current === 'string' ? current : null);
      }
    }
    yield* remaining();
  }

  private failure(reason: string): Error { return corrupt(this.options.revision ?? 'Merkle root', reason); }
}

/** Roots must be pinned by the caller. Returning false suppresses a previously traversed subtree. */
export function visitMerklePages(db: Database, roots: Iterable<string>, visitor: MerkleVisitor, options: MerklePageOptions = {}): void {
  const tree = new PageTree(db, options);
  const pending: (string | PageRef)[] = [];
  for (const root of roots) {
    pending.push(root);
    while (pending.length) {
      const candidate = pending.pop()!;
      const expected = typeof candidate === 'string' ? undefined : candidate;
      const hash = typeof candidate === 'string' ? candidate : candidate.hash;
      const { page } = tree.read(hash, expected);
      if (visitor.markPage(hash) === false) continue;
      if (isLeaf(page)) {
        for (const { value } of page.items) if (Array.isArray(value)) {
          const entry = value[1] as PackedEntry;
          if (entry[1]) visitor.markObject(entry[1], entry[2]);
        }
      } else for (let i = page.items.length - 1; i >= 0; i--) pending.push(page.items[i]!);
    }
  }
}
