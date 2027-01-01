import { directoryMode } from '../baseline/baseline-files.ts';
import { checkPath, digest, isControl, order } from '../baseline/baseline-git.ts';
import type { BaseEntry } from '../baseline/baseline.ts';
import type { WorkspaceEntry } from '../workspace/workspace.ts';
import { readContent, withContentAccess, withContentReader, writeContent,
  type ContentReader, type ContentWriteReservation } from '../storage/content-objects.ts';

export type TreeEntry = BaseEntry & Partial<Pick<WorkspaceEntry, 'fileId' | 'revision' | 'baseFileId'>>;
export type Span = { start: number; end: number; outputStart: number; outputEnd: number; ambiguous?: true };
export type FileDelta = { path: string; before: TreeEntry | null; after: TreeEntry | null; spans?: Span[] };
export interface ReplayProof {
  changes: TreeEntry[];
  candidateTree: string;
  workTree: string;
  inputTree: string;
  remainder: FragmentReplay[];
  selected?: FragmentReplay[];
}
type FragmentReplay = { id: string; author: string | null; revision: number; files: FileDelta[] };
// `ticketId` and `specRev` are persisted names for the author's execution ID and version, not a ticket record.
export type Fragment = {
  id: string; revision: number; callId: string; attemptId: string | null; ticketId: string | null;
  member: string | null; specRev: number | null; seq: number; files: FileDelta[];
  prerequisites: string[]; status: 'eligible' | 'generated' | 'failed' | 'unauthorized' | 'unknown';
};

export type Tree = Map<string, TreeEntry>;
const overlayIdentities = new WeakMap<Tree, ReadonlyMap<string, string>>();
export const baselineIdentities = (tree: Tree) => overlayIdentities.get(tree);

export function setBaselineIdentities(tree: Tree, ids: ReadonlyMap<string, string>): void {
  if (ids.size) overlayIdentities.set(tree, ids);
}

export function inheritBaselineIdentities(tree: Tree, ...sources: Tree[]): void {
  inheritBaselineIdentitiesFrom(tree, sources);
}

/** Sources inherit in order; record origins absent from the first source even when no live entry exists. */
export function inheritBaselineIdentitiesFrom(tree: Tree, sources: readonly Tree[], added?: Set<string>): void {
  let inherited = sources[0] && overlayIdentities.get(sources[0]);
  let combined: Map<string, string> | undefined;
  for (let i = 1; i < sources.length; i++) {
    const identities = overlayIdentities.get(sources[i]!);
    if (!identities || identities === inherited) continue;
    if (!inherited) {
      inherited = identities;
      if (added) for (const path of identities.keys()) added.add(path);
      continue;
    }
    combined ??= new Map(inherited);
    for (const [path, id] of identities) {
      const previous = combined.get(path);
      if (previous && previous !== id) throw new Error(`Conflicting V0 identity at ${path}`);
      if (previous === undefined) added?.add(path);
      combined.set(path, id);
    }
  }
  if (inherited) overlayIdentities.set(tree, combined ?? inherited);
}
type Step = { fragment: Fragment; offsets: Map<string, number[]> };
export interface ContributionObjects { read(entry: TreeEntry): Buffer; write(bytes: Buffer): string; }
const objectRoots = new WeakMap<ContributionObjects, string>();
const hash = /^[0-9a-f]{64}$/;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
// Non-ASCII authorization uses the exact spelling; JavaScript does not implement CompareStringOrdinal.
export const pathKey = (path: string) => process.platform === 'win32'
  ? path.replace(/[A-Z]/g, letter => letter.toLowerCase()) : path;
export function coversPath(scope: string, path: string): boolean {
  const a = pathKey(scope), b = pathKey(path);
  return a === b || b.startsWith(`${a}/`);
}
export const relatedPaths = (a: string, b: string) => coversPath(a, b) || coversPath(b, a);

function readObject(read: ContentReader['read'], entry: TreeEntry): Buffer {
  if (!entry.object || !hash.test(entry.object)) throw new Error(`Invalid workspace object for ${entry.path}`);
  return read(entry.object, entry.size);
}

export function contributionObjects(root: string): ContributionObjects {
  const read: ContentReader['read'] = (digest, size) => readContent(root, digest, size);
  const objects = { read: (entry: TreeEntry) => readObject(read, entry), write: (bytes: Buffer) => writeContent(root, bytes) };
  objectRoots.set(objects, root);
  return objects;
}

function same(a: TreeEntry | undefined | null, b: TreeEntry | undefined | null) {
  if (!a || !b) return !a && !b;
  return a.path === b.path && a.mode === b.mode && a.size === b.size && a.object === b.object &&
    (a.fileId === undefined || b.fileId === undefined || a.fileId === b.fileId);
}

export function overlayTree(baseline: readonly TreeEntry[], overlay: readonly TreeEntry[], ancestry?: Tree): Tree {
  const tree = new Map(baseline.map(entry => [entry.path, entry]));
  const identities = new Map<string, string>();
  const inherited = ancestry && overlayIdentities.get(ancestry);
  for (const entry of overlay) {
    checkPath(entry.path);
    if (isControl(entry.path)) throw new Error(`Control path in workspace ${entry.path}`);
    const original = tree.get(entry.path);
    if (original) {
      const originalId = ancestry ? undefined : original.fileId;
      const removedId = !entry.mode && (!ancestry || !original.fileId) ? entry.fileId : undefined;
      const id = inherited?.get(entry.path) ?? original.baseFileId ?? entry.baseFileId ?? originalId ?? removedId;
      if (id) identities.set(entry.path, id);
    }
    if (!entry.mode) tree.delete(entry.path);
  }
  for (const entry of overlay) if (entry.mode) tree.set(entry.path, entry);
  validateTree(tree);
  if (identities.size) overlayIdentities.set(tree, identities);
  if (ancestry && inherited) inheritBaselineIdentities(tree, tree, ancestry);
  return tree;
}

function validateTree(tree: Tree) {
  const names = new Set<string>();
  for (const entry of tree.values()) {
    const path = pathKey(entry.path);
    if (names.has(path)) throw new Error(`Workspace path collision: ${entry.path}`);
    names.add(path);
    const slash = entry.path.lastIndexOf('/');
    if (slash !== -1 && tree.get(entry.path.slice(0, slash))?.mode !== 0o040000) {
      throw new Error(`Workspace parent missing or not a directory: ${entry.path}`);
    }
    if (entry.mode === 0o040000 ? (entry.object !== null || entry.size !== 0) :
      ![0o100644, 0o100755].includes(entry.mode) || !entry.object || !hash.test(entry.object) ||
      !Number.isSafeInteger(entry.size) || entry.size < 0) throw new Error(`Invalid workspace entry: ${entry.path}`);
  }
}

export function treeDeltas(before: Tree, after: Tree, journal: readonly TreeEntry[] = [], mappingPaths?: Set<string>): FileDelta[] {
  const files: FileDelta[] = [];
  if (before === after) return files;
  const removed = journal.length ? new Map(journal.filter(entry => !entry.mode).map(entry => [entry.path, entry])) : undefined;
  const oldIds = overlayIdentities.get(before), newIds = overlayIdentities.get(after);
  for (const [path, from] of before) {
    const to = after.get(path);
    if (mappingPaths && to !== from && (!same(from, to) || from.fileId !== to?.fileId || from.baseFileId !== to?.baseFileId)) {
      mappingPaths.add(path);
    }
    const tombstone = removed?.get(path);
    const baseFileId = from.baseFileId ?? to?.baseFileId ?? tombstone?.baseFileId ?? tombstone?.fileId ??
      oldIds?.get(path) ?? newIds?.get(path);
    const original = from.fileId === undefined && baseFileId ? { ...from, fileId: baseFileId } : from;
    const current = to && to.fileId === undefined && baseFileId ? { ...to, fileId: baseFileId } : to;
    if (!same(original, current)) files.push({ path, before: original, after: current ?? null });
  }
  for (const [path, to] of after) if (!before.has(path)) {
    mappingPaths?.add(path);
    files.push({ path, before: null, after: to });
  }
  return files.sort(order);
}

export function portableDelta(before: Tree, after: Tree, journal?: readonly TreeEntry[]): TreeEntry[] {
  const rebuilt = new Set<string>();
  const changes: TreeEntry[] = treeDeltas(before, after, journal).map(file => {
    if (file.before?.mode === directoryMode && file.after?.mode === directoryMode) rebuilt.add(file.path);
    return file.after ?? { path: file.path, mode: 0, object: null, size: 0, fileId: file.before?.fileId, baseFileId: file.before?.baseFileId };
  });
  if (!rebuilt.size) return changes;
  const included = new Set(changes.map(entry => entry.path));
  // Installing a new directory identity creates an empty node, even at an existing path.
  for (const [path, entry] of after) {
    if (included.has(path)) continue;
    for (let slash = path.lastIndexOf('/'); slash !== -1; slash = path.lastIndexOf('/', slash - 1)) {
      if (!rebuilt.has(path.slice(0, slash))) continue;
      const fileId = entry.fileId ?? before.get(path)?.fileId;
      if (!fileId) throw new Error(`AUDIT_UNKNOWN: missing retained file identity for ${path}.`);
      changes.push(entry.fileId ? entry : { ...entry, fileId });
      break;
    }
  }
  return changes.sort(order);
}

function text(bytes: Buffer) {
  if (bytes.includes(0)) return;
  try { return utf8.decode(bytes); } catch { return; }
}

function lines(value: string) {
  return value.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

function ends(lines: readonly string[]) {
  const offsets = new Uint32Array(lines.length + 1);
  for (let i = 0; i < lines.length; i++) offsets[i + 1] = offsets[i]! + Buffer.byteLength(lines[i]!);
  return offsets;
}

const continuation = (byte: number | undefined) => byte !== undefined && (byte & 0xc0) === 0x80;

const alignmentBudget = 240_000;
export const textComparisonLimit = 2 * 1024 * 1024;
type DiffFailure = 'binary' | 'budget' | 'ambiguous';

// An edit path is allowed to skip a character only if doing so is optimal.
// A character is an unchanged anchor only when every optimal path matches
// it at the same position. Between anchors, keep ambiguity local.
function characterSpans(a: Buffer, b: Buffer, from: Span, result: Span[], budget: { left: number }): 'budget' | undefined {
  const { start, end, outputStart, outputEnd } = from;
  if (from.ambiguous) { result.push(from); return; }
  const old = a.subarray(start, end), next = b.subarray(outputStart, outputEnd);
  if (old.equals(next)) return;
  if (!old.length || !next.length) { result.push(from); return; }
  if (old.length / 4 >= budget.left) return 'budget';
  const A = Array.from(utf8.decode(old)), B = Array.from(utf8.decode(next));
  const rows = A.length + 1;
  const banded = rows * (B.length + 1) > budget.left;
  const radius = banded ? Math.floor((Math.floor(budget.left / rows) - 1) / 2) : 0;
  const lengthDifference = Math.abs(A.length - B.length);
  if (banded && radius < lengthDifference) return 'budget';
  const stride = banded ? 2 * radius + 1 : B.length + 1;
  const cells = rows * stride;
  budget.left -= cells;
  const down = banded ? stride - 1 : stride, across = down + 1;
  const distance = new Uint32Array(cells);
  for (let i = A.length; i >= 0; i--) {
    const lo = banded ? Math.max(0, i - radius) : 0, hi = banded ? Math.min(B.length, i + radius) : B.length;
    for (let j = hi; j >= lo; j--) {
      const column = banded ? j - i + radius : j, at = i * stride + column;
      if (i === A.length && j === B.length) continue;
      let cost = Infinity;
      if (i < A.length && (!banded || column > 0)) cost = distance[at + down]! + 1;
      if (j < B.length && column + 1 < stride) cost = Math.min(cost, distance[at + 1]! + 1);
      if (i < A.length && j < B.length) cost = Math.min(cost, distance[at + across]! + Number(A[i] !== B[j]));
      distance[at] = Number.isFinite(cost) ? cost : A.length + B.length + 1;
    }
  }
  // Leaving the band and returning to the final diagonal would require
  // at least this many indels. A cheaper path proves all optimal paths
  // stay inside, including a single substitution on a very wide line.
  if (banded && distance[radius]! >= 2 * (radius + 1) - lengthDifference) return 'budget';
  const x = ends(A), y = ends(B);
  const reachable = new Uint8Array(cells);
  reachable[radius] = 1;
  let firstA = 0, firstB = 0;
  let ambiguous: true | undefined;
  const append = (i: number, j: number) => {
    if (i === firstA && j === firstB) return;
    result.push({ start: start + x[firstA]!, end: start + x[i]!,
      outputStart: outputStart + y[firstB]!, outputEnd: outputStart + y[j]!,
      ...(ambiguous ? { ambiguous } : {}) });
    ambiguous = undefined;
  };
  for (let i = 0; i < A.length; i++) {
    let edges = 0, match = -1;
    const lo = banded ? Math.max(0, i - radius) : 0, hi = banded ? Math.min(B.length, i + radius) : B.length;
    for (let j = lo; j <= hi; j++) {
      const column = banded ? j - i + radius : j, at = i * stride + column;
      if (!reachable[at]) continue;
      const cost = distance[at]!;
      if ((!banded || column > 0) && distance[at + down]! + 1 === cost) {
        reachable[at + down] = 1;
        edges++;
      }
      if (j === B.length) continue;
      if (column + 1 < stride && distance[at + 1]! + 1 === cost) reachable[at + 1] = 1;
      const equal = A[i] === B[j];
      if (distance[at + across]! + Number(!equal) === cost) {
        reachable[at + across] = 1;
        edges++;
        if (equal) match = j;
      }
    }
    if (edges > 1) ambiguous = true;
    if (edges === 1 && match >= 0) {
      append(i, match);
      firstA = i + 1;
      firstB = match + 1;
    }
  }
  append(A.length, B.length);
  return undefined;
}

export function diffSpans(a: Buffer, b: Buffer): Span[] | DiffFailure {
  if (a.equals(b)) return [];
  if (Math.max(a.length, b.length) > textComparisonLimit) return 'budget';
  const old = text(a), next = text(b);
  if (old === undefined || next === undefined) return 'binary';
  const A = lines(old), B = lines(next);
  let start = 0, endA = A.length, endB = B.length;
  if ((endA + 1) * (endB + 1) > alignmentBudget) {
    const occurrences = new Map<string, number>();
    for (const side of [A, B]) for (const line of side) occurrences.set(line, (occurrences.get(line) ?? 0) + 1);
    // A unique line in an identical prefix/suffix must occur in every optimal alignment.
    // Trim only through such anchors; repeated lines at either edge remain in the proof.
    for (let i = 0; i < endA && i < endB && A[i] === B[i]; i++) {
      if (occurrences.get(A[i]!) === 2) start = i + 1;
    }
    for (let a = endA - 1, b = endB - 1; a >= start && b >= start && A[a] === B[b]; a--, b--) {
      if (occurrences.get(A[a]!) === 2) { endA = a; endB = b; }
    }
  }
  const stride = endB - start + 1;
  const cells = (endA - start + 1) * stride;
  if (cells > alignmentBudget) return 'budget';
  const lcs = new Uint16Array(cells);
  for (let i = endA - 1; i >= start; i--) for (let j = endB - 1; j >= start; j--) {
    const at = (i - start) * stride + j - start;
    lcs[at] = A[i] === B[j] ? lcs[at + stride + 1]! + 1 : Math.max(lcs[at + stride]!, lcs[at + 1]!);
  }
  // Count possible matching pairs at each LCS rank, rather than choosing one
  // alignment of repeated lines and masking otherwise independent hunks.
  const length = lcs[0]!;
  const pairs = new Int32Array(length);
  const prefix = new Uint16Array(stride);
  for (let i = start; i < endA; i++) {
    let diagonal = 0;
    for (let j = start; j < endB; j++) {
      const k = j - start;
      const above = prefix[k + 1]!;
      if (A[i] === B[j]) {
        const at = (i - start) * stride + k + 1;
        if (diagonal + 1 + lcs[at + stride]! === length) pairs[diagonal] = pairs[diagonal] ? -1 : at;
        prefix[k + 1] = diagonal + 1;
      } else prefix[k + 1] = Math.max(above, prefix[k]!);
      diagonal = above;
    }
  }
  const x = ends(A), y = ends(B);
  const spans: Span[] = [];
  const budget = { left: alignmentBudget };
  let startA = start, startB = start;
  let ambiguous: true | undefined;
  const append = (i: number, j: number) => {
    const span = { start: x[startA]!, end: x[i]!, outputStart: y[startB]!, outputEnd: y[j]! };
    if (a.subarray(span.start, span.end).equals(b.subarray(span.outputStart, span.outputEnd))) return;
    const failure = characterSpans(a, b, ambiguous ? { ...span, ambiguous } : span, spans, budget);
    ambiguous = undefined;
    return failure;
  };
  for (const pair of pairs) {
    if (pair < 0) { ambiguous = true; continue; }
    const i = start + Math.floor((pair - 1) / stride), j = start + (pair - 1) % stride;
    if (append(i, j)) return 'budget';
    startA = i + 1;
    startB = j + 1;
  }
  if (append(endA, endB)) return 'budget';
  return provenSpans(a, b, spans) ? spans : 'ambiguous';
}

export function describeDelta(file: FileDelta, objects: ContributionObjects): FileDelta {
  const { before, after } = file;
  if (!before?.object || !after?.object || before.object === after.object || before.mode !== after.mode ||
    before.fileId !== after.fileId || Math.max(before.size, after.size) > textComparisonLimit) return file;
  const root = objectRoots.get(objects);
  const spans = root === undefined ? diffSpans(objects.read(before), objects.read(after)) :
    withContentReader(root, reader => diffSpans(readObject(reader.read, before), readObject(reader.read, after)));
  return Array.isArray(spans) ? { ...file, spans } : file;
}

export const width = (span: Span) => span.end - span.start;
export const inserted = (span: Span) => span.outputEnd - span.outputStart;

export function provenSpans(before: Buffer, after: Buffer, spans: readonly Span[]): boolean {
  let from = 0, to = 0;
  for (const span of spans) {
    if (![span.start, span.end, span.outputStart, span.outputEnd].every(Number.isSafeInteger) ||
        span.start < from || span.end < span.start || span.end > before.length ||
        span.outputStart < to || span.outputEnd < span.outputStart || span.outputEnd > after.length ||
        [before[span.start], before[span.end], after[span.outputStart], after[span.outputEnd]].some(continuation) ||
        !before.subarray(from, span.start).equals(after.subarray(to, span.outputStart))) return false;
    from = span.end;
    to = span.outputEnd;
  }
  return before.subarray(from).equals(after.subarray(to));
}

export function refineSpans(before: Buffer, after: Buffer, spans: readonly Span[]): Span[] | undefined {
  if (!provenSpans(before, after, spans) || text(before) === undefined || text(after) === undefined) return;
  const refined: Span[] = [];
  const budget = { left: alignmentBudget };
  for (const span of spans) if (characterSpans(before, after, span, refined, budget)) return;
  return refined;
}

// Translate an unchanged boundary through ordered spans, choosing its side
// explicitly if another edit inserts or deletes at exactly that boundary.
function boundary(spans: readonly Span[], point: number, inverse: boolean, after: boolean): number {
  let low = 0, high = spans.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const end = inverse ? spans[mid]!.outputEnd : spans[mid]!.end;
    if (end < point || after && end === point) low = mid + 1;
    else high = mid;
  }
  const span = spans[low];
  if (span) {
    const start = inverse ? span.outputStart : span.start, end = inverse ? span.outputEnd : span.end;
    const mappedStart = inverse ? span.start : span.outputStart, mappedEnd = inverse ? span.end : span.outputEnd;
    if (point >= start) {
      if (point === start && start !== end) return mappedStart;
      if (point === end && start !== end) return mappedEnd;
      return after ? mappedEnd : mappedStart;
    }
  }
  const prior = spans[low - 1];
  return prior ? point + (inverse ? prior.end - prior.outputEnd : prior.outputEnd - prior.end) : point;
}

export function composeSpans(first: readonly Span[], second: readonly Span[]): Span[] {
  // Connect ranges in the intermediate image only where they actually overlap.
  // In particular `[1, 2)` and an insertion at `2` remain separate effects.
  const events: { start: number; end: number; before?: Span; after?: Span }[] =
    first.map(span => ({ start: span.outputStart, end: span.outputEnd, before: span }));
  for (const span of second) events.push({ start: span.start, end: span.end, after: span });
  events.sort((a, b) => a.start - b.start || a.end - b.end);
  const result: Span[] = [];
  for (let i = 0; i < events.length;) {
    const start = events[i]!.start;
    let end = events[i]!.end;
    let a0 = Infinity, a1 = -Infinity, b0 = Infinity, b1 = -Infinity;
    let ambiguous: true | undefined;
    do {
      const event = events[i++]!;
      end = Math.max(end, event.end);
      if (event.before) {
        a0 = Math.min(a0, event.before.start);
        a1 = Math.max(a1, event.before.end);
      }
      if (event.after) {
        b0 = Math.min(b0, event.after.outputStart);
        b1 = Math.max(b1, event.after.outputEnd);
      }
      ambiguous ||= event.before?.ambiguous || event.after?.ambiguous;
    } while (i < events.length && (events[i]!.start < end ||
      start === end && events[i]!.start === start && events[i]!.end === end));
    const span: Span = {
      start: Math.min(a0, boundary(first, start, true, true)),
      end: Math.max(a1, boundary(first, end, true, false)),
      outputStart: Math.min(b0, boundary(second, start, false, true)),
      outputEnd: Math.max(b1, boundary(second, end, false, false)),
      ...(ambiguous ? { ambiguous } : {}),
    };
    const previous = result.at(-1);
    // Two writes into the same original insertion anchor are one net insertion.
    if (previous && previous.start === previous.end && span.start === span.end && previous.end === span.start) {
      previous.outputEnd = Math.max(previous.outputEnd, span.outputEnd);
      if (span.ambiguous) previous.ambiguous = true;
    } else result.push(span);
  }
  return result;
}

// An ambiguous envelope includes every possible insertion anchor; a proven
// half-open range otherwise leaves independently anchored boundary inserts alone.
function intersects(a: Span, b: Span): boolean {
  if (width(a) && width(b)) return a.start < b.end && b.start < a.end;
  if (!width(a) && !width(b)) return a.start === b.start;
  const [point, range] = width(a) ? [b, a] : [a, b];
  return point.start > range.start && point.start < range.end ||
    range.ambiguous === true && point.start >= range.start && point.start <= range.end;
}

function nextScalar(bytes: Buffer, point: number): number {
  do { point++; } while (continuation(bytes[point]));
  return point;
}

// A deletion has no output boundaries to guess. For a replacement, a cut
// is justified only by the one-to-one scalar alignment of a proven span.
export function clipSpan(before: Buffer, after: Buffer, span: Span, start: number, end: number): Span | undefined {
  if (start === span.start && end === span.end) return span;
  if (span.ambiguous || start < span.start || end > span.end || start > end ||
    continuation(before[start]) || continuation(before[end])) return;
  if (!inserted(span)) return { start, end, outputStart: span.outputStart, outputEnd: span.outputEnd };
  let outputStart: number | undefined, outputEnd: number | undefined;
  let a = span.start, b = span.outputStart;
  while (true) {
    if (a === start) outputStart = b;
    if (a === end) outputEnd = b;
    if (a === span.end || b === span.outputEnd) break;
    a = nextScalar(before, a);
    b = nextScalar(after, b);
  }
  if (a === span.end && b === span.outputEnd && outputStart !== undefined && outputEnd !== undefined) {
    return { start, end, outputStart, outputEnd };
  }
}

class ByteComposition {
  private readonly parts: Buffer[] = [];
  private seek = 0;
  private delta = 0;

  constructor(private readonly base: Buffer) {}

  append(start: number, end: number, output: Buffer): number {
    this.parts.push(this.base.subarray(this.seek, start), output);
    this.seek = end;
    const outputStart = start + this.delta;
    this.delta += output.length - (end - start);
    return outputStart;
  }

  finish() {
    this.parts.push(this.base.subarray(this.seek));
    return Buffer.concat(this.parts, this.base.length + this.delta);
  }
}

// Even if the output has several optimal internal alignments, a complete
// replacement with no surviving scalar provably overlaps its whole old range.
function completelyReplaced(before: Buffer, after: Buffer, span: Span): boolean {
  if (!width(span)) return false;
  const old = utf8.decode(before.subarray(span.start, span.end));
  const next = utf8.decode(after.subarray(span.outputStart, span.outputEnd));
  const small = old.length < next.length ? old : next;
  const large = old.length < next.length ? next : old;
  const replaced = new Set(small);
  for (const scalar of large) if (replaced.has(scalar)) return false;
  return true;
}

type ByteEdit = { span: Span; output: Buffer; side: 'ours' | 'theirs' };
type ByteConflict = { reason: DiffFailure | 'overlap'; ours?: Span; theirs?: Span };
type ByteMerge = { bytes: Buffer; spans: Span[]; oursOnly: Span[]; equivalent: Span[]; superseded: Span[]; conflicts?: never } |
  { conflicts: ByteConflict[] };

export function mergeContent(base: Buffer, ours: Buffer, theirs: Buffer,
  known?: { ours?: readonly Span[]; theirs?: readonly Span[]; preferTheirs?: true | ((span: Span) => boolean) }): ByteMerge {
  const oursOnly: Span[] = [], equivalent: Span[] = [], superseded: Span[] = [];
  const empty = { spans: [], oursOnly, equivalent, superseded };
  if (ours.equals(theirs) || ours.equals(base)) return { bytes: theirs, ...empty };
  const a = (known?.ours && refineSpans(base, ours, known.ours)) ?? diffSpans(base, ours);
  if (theirs.equals(base)) return { bytes: ours, ...empty,
    ...(Array.isArray(a) ? { spans: a, oursOnly: a } : {}) };
  const b = (known?.theirs && refineSpans(base, theirs, known.theirs)) ?? diffSpans(base, theirs);
  if (typeof a === 'string' || typeof b === 'string') {
    return { conflicts: [{ reason: a === 'binary' || b === 'binary' ? 'binary' : typeof a === 'string' ? a : b as DiffFailure }] };
  }
  const edits: ByteEdit[] = [];
  const conflicts: ByteConflict[] = [];
  let cursor = 0;
  for (const left of a) {
    const save = (span: Span) => {
      oursOnly.push(span);
      edits.push({ span, output: ours.subarray(span.outputStart, span.outputEnd), side: 'ours' });
    };
    let from = left.start;
    let consumed = false;
    const kept: Span[] = [], same: Span[] = [], removed: Span[] = [];
    const clip = (start: number, end: number) => clipSpan(base, ours, left, start, end);
    while (cursor < b.length && b[cursor]!.end < left.start) cursor++;
    for (let i = cursor; i < b.length && b[i]!.start <= left.end; i++) {
      const right = b[i]!;
      if (!intersects(left, right)) continue;
      const start = Math.max(left.start, right.start), end = Math.min(left.end, right.end);
      const local = clip(start, end);
      const incoming = clipSpan(base, theirs, right, start, end);
      const identical = local && incoming && (width(left) === 0) === (width(right) === 0) &&
        ours.subarray(local.outputStart, local.outputEnd).equals(theirs.subarray(incoming.outputStart, incoming.outputEnd));
      if (!local || !identical && (
          known?.preferTheirs !== true && !(incoming && known?.preferTheirs?.(incoming)) ||
          left.ambiguous && (local !== left || !completelyReplaced(base, ours, left)) ||
          right.ambiguous && (incoming !== right || !completelyReplaced(base, theirs, right)))) {
        conflicts.push({ reason: left.ambiguous || right.ambiguous ? 'ambiguous' : 'overlap', ours: left, theirs: right });
        continue;
      }
      if (from < start) kept.push(clip(from, start)!);
      if (identical) same.push(local);
      else if (width(local) || !width(left)) removed.push(local);
      from = end;
      consumed = true;
    }
    if (!consumed) save(left);
    else {
      for (const span of kept) save(span);
      if (from < left.end) save(clip(from, left.end)!);
      equivalent.push(...same);
      superseded.push(...removed);
    }
  }
  if (conflicts.length) return { conflicts };
  if (!edits.length) return { bytes: theirs, spans: [], oursOnly, equivalent, superseded };
  for (const span of b) edits.push({ span, output: theirs.subarray(span.outputStart, span.outputEnd), side: 'theirs' });
  edits.sort((x, y) => x.span.start - y.span.start || x.span.end - y.span.end);
  const composition = new ByteComposition(base);
  const spans: Span[] = [];
  let targetShift = 0;
  for (const { span, output, side } of edits) {
    const outputStart = composition.append(span.start, span.end, output);
    if (side === 'ours') spans.push({ ...span, start: span.start + targetShift, end: span.end + targetShift,
      outputStart, outputEnd: outputStart + output.length });
    else targetShift += output.length - width(span);
  }
  const bytes = composition.finish();
  if (!provenSpans(theirs, bytes, spans)) return { conflicts: [{ reason: 'ambiguous' }] };
  return { bytes, spans, oursOnly, equivalent, superseded };
}

export function fragmentFiles(files: FileDelta[]): FileDelta[][] {
  const sets = files.map((_, i) => i);
  function root(i: number): number {
    while (sets[i] !== i) { sets[i] = sets[sets[i]!]!; i = sets[i]!; }
    return i;
  }
  const identities = new Map<string, number>();
  const byPath = new Map(files.map((file, index) => [pathKey(file.path), index]));
  for (const [i, file] of files.entries()) {
    for (const entry of [file.before, file.after]) if (entry?.fileId) {
      const existing = identities.get(entry.fileId);
      if (existing === undefined) identities.set(entry.fileId, i);
      else sets[root(i)] = root(existing);
    }
    let path = pathKey(file.path);
    for (let slash = path.lastIndexOf('/'); slash !== -1; slash = path.lastIndexOf('/')) {
      path = path.slice(0, slash);
      const parent = byPath.get(path);
      if (parent !== undefined) sets[root(i)] = root(parent);
    }
  }
  const groups = new Map<number, FileDelta[]>();
  for (const [i, file] of files.entries()) {
    const key = root(i), members = groups.get(key);
    if (members) members.push(file);
    else groups.set(key, [file]);
  }
  return [...groups.values()];
}

function step(fragment: Fragment): Step { return { fragment, offsets: new Map() }; }
function offsets(edit: Step, file: FileDelta) { return edit.offsets.get(file.path) ?? file.spans!.map(span => span.start); }

// Commute A followed by B. Refuse edits touching the content introduced by A, or the same insertion anchor.
function commute(A: Step, B: Step): [Step, Step] | null {
  let newA: Map<string, number[]> | undefined, newB: Map<string, number[]> | undefined;
  for (const a of A.fragment.files) for (const b of B.fragment.files) {
    if (!relatedPaths(a.path, b.path)) continue;
    if (a.path !== b.path || !a.spans || !b.spans) return null;
    const atA = offsets(A, a), atB = offsets(B, b);
    const shiftA = atA.slice(), shiftB = atB.slice();
    let prior = 0;
    for (const [i, left] of a.spans.entries()) {
      const low = atA[i]! + prior, high = low + inserted(left);
      for (const [j, right] of b.spans.entries()) {
        const start = atB[j]!, end = start + width(right);
        const oppositeDeletion = (!width(left) || left.ambiguous) && width(right) && (!inserted(right) || right.ambiguous) ||
          !width(left) && right.ambiguous;
        const replacementBoundary = width(left) && inserted(left) && !left.ambiguous;
        if (end < low || end === low && (start < low ? !oppositeDeletion : replacementBoundary)) {
          shiftA[i]! += inserted(right) - width(right);
        } else if (start > high || start === high && (end > start ? !oppositeDeletion : replacementBoundary)) {
          shiftB[j]! -= inserted(left) - width(left);
        } else return null;
      }
      prior += inserted(left) - width(left);
    }
    (newA ??= new Map(A.offsets)).set(a.path, shiftA);
    (newB ??= new Map(B.offsets)).set(b.path, shiftB);
  }
  return [newB ? { fragment: B.fragment, offsets: newB } : B, newA ? { fragment: A.fragment, offsets: newA } : A];
}

export function fragmentPrerequisites(previous: readonly Fragment[], fragment: Fragment): string[] {
  const dependencies = new Set<string>();
  for (const file of fragment.files) {
    let next = step({ ...fragment, files: [file] });
    for (let i = previous.length - 1; i >= 0; i--) {
      const prior = previous[i]!;
      const swapped = commute(step(prior), next);
      if (!swapped) { dependencies.add(prior.id); break; }
      next = swapped[0];
    }
  }
  return [...dependencies];
}

function apply(tree: Tree, edit: Step, objects: ContributionObjects): FileDelta[] {
  const updates: FileDelta[] = [];
  for (const file of edit.fragment.files) {
    const current = tree.get(file.path);
    if (same(current, file.before) && !edit.offsets.has(file.path)) {
      updates.push(file);
      continue;
    }
    if (!current || !file.before || !file.after || !file.spans || current.mode !== file.before.mode ||
      Math.max(current.size, file.before.size, file.after.size) > textComparisonLimit ||
      (current.fileId && file.before.fileId && current.fileId !== file.before.fileId)) {
      throw new Error(`REPLAY_MISMATCH: ${edit.fragment.id} at ${file.path}`);
    }
    const before = objects.read(file.before), after = objects.read(file.after);
    const bytes = current.object === file.before.object ? before : objects.read(current);
    const positions = offsets(edit, file);
    const composition = new ByteComposition(bytes);
    const spans: Span[] = [];
    let seek = 0;
    for (const [i, span] of file.spans.entries()) {
      const at = positions[i]!, end = at + width(span);
      if (at < seek || end > bytes.length || !bytes.subarray(at, end).equals(before.subarray(span.start, span.end))) {
        throw new Error(`REPLAY_MISMATCH: ${edit.fragment.id} has a different preimage at ${file.path}:${at}`);
      }
      const outputStart = composition.append(at, end, after.subarray(span.outputStart, span.outputEnd));
      spans.push({ ...span, start: at, end, outputStart, outputEnd: outputStart + inserted(span) });
      seek = end;
    }
    const result = composition.finish();
    if (text(result) === undefined) throw new Error(`REPLAY_MISMATCH: text edits produce invalid content at ${file.path}`);
    // A commuted byte edit keeps the original file identity even when its
    // fixed V0 preimage has not yet been bound to a native ID.
    const preimage = !current.fileId && file.before.fileId && file.before.fileId === file.after.fileId
      ? { ...current, fileId: file.before.fileId } : current;
    updates.push({ path: file.path, before: preimage, after: { ...file.after, size: result.length, object: objects.write(result) }, spans });
  }
  for (const { path, after } of updates) if (after) tree.set(path, after); else tree.delete(path);
  return updates;
}

export function treeHash(tree: Tree) {
  return digest(JSON.stringify([...tree.values()].sort(order).map(entry => [entry.path, entry.mode, entry.object, entry.size, entry.fileId ?? null])));
}

export function proveReplay(base: Tree, work: Tree, fragments: readonly Fragment[], selected: ReadonlySet<string>, objects: ContributionObjects,
  options?: { retainSelected?: boolean; reservation?: ContentWriteReservation }): ReplayProof {
  const root = objectRoots.get(objects);
  if (root !== undefined) {
    return withContentAccess(root, (reader, write) =>
      proveReplay(base, work, fragments, selected, { read: entry => readObject(reader.read, entry), write }, options), options?.reservation);
  }
  const original = new Map(base);
  for (const fragment of fragments) apply(original, step(fragment), objects);
  if (treeDeltas(original, work).length) throw new Error('AUDIT_UNKNOWN: original ledger does not reconstruct the checkpoint.');
  const ordered = fragments.map(step);
  let selectedCount = 0;
  for (let i = 0; i < ordered.length; i++) {
    if (!selected.has(ordered[i]!.fragment.id)) continue;
    for (let j = i; j > selectedCount; j--) {
      const A = ordered[j - 1]!, B = ordered[j]!;
      const swapped = commute(A, B);
      if (!swapped) throw new Error(`NEEDS_INPUT: ${B.fragment.id} requires ${A.fragment.id} (${A.fragment.member ?? 'unknown author'}) at ${A.fragment.files.map(file => file.path).join(', ')}`);
      [ordered[j - 1], ordered[j]] = swapped;
    }
    selectedCount++;
  }
  const candidate = new Map(base);
  const journal = new Map<string, TreeEntry>();
  const seen = new Set<string>();
  const retained: FragmentReplay[] | undefined = options?.retainSelected ? [] : undefined;
  for (let i = 0; i < selectedCount; i++) {
    const edit = ordered[i]!;
    const { fragment } = edit;
    const files = apply(candidate, edit, objects);
    retained?.push({ id: fragment.id, author: fragment.attemptId, revision: fragment.revision, files });
    for (const file of files) {
      if (seen.has(file.path)) continue;
      seen.add(file.path);
      // Bind a baseline identity from its first verified preimage, never from a recreation.
      if (file.before?.fileId && !base.get(file.path)?.fileId) {
        journal.set(file.path, { ...file.before, mode: 0, object: null, size: 0 });
      }
    }
  }
  validateTree(candidate);
  const restored = new Map(candidate);
  const remainder: ReplayProof['remainder'] = [];
  for (let i = selectedCount; i < ordered.length; i++) {
    const edit = ordered[i]!, { fragment } = edit;
    remainder.push({ id: fragment.id, author: fragment.attemptId, revision: fragment.revision, files: apply(restored, edit, objects) });
  }
  if (treeDeltas(restored, work).length) throw new Error('REPLAY_MISMATCH: the candidate and unselected fragments do not reconstruct the checkpoint.');
  return { changes: portableDelta(base, candidate, [...journal.values()]), candidateTree: treeHash(candidate), workTree: treeHash(work),
    inputTree: treeHash(base), remainder, ...(retained ? { selected: retained } : {}) };
}
