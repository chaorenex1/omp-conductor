import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { directoryMode, objectWriter, safeControl } from './baseline-files.ts';
import { checkPath, digest, isControl, order } from './baseline-git.ts';
import type { BaseEntry } from './baseline.ts';
import type { WorkspaceEntry } from './workspace.ts';

type TreeEntry = BaseEntry & Partial<Pick<WorkspaceEntry, 'fileId' | 'revision' | 'baseFileId'>>;
export type Span = { start: number; end: number; outputStart: number; outputEnd: number };
export type FileDelta = { path: string; before: TreeEntry | null; after: TreeEntry | null; spans?: Span[] };
export interface ReplayProof {
  changes: TreeEntry[];
  candidateTree: string;
  workTree: string;
  inputTree: string;
  remainder: { id: string; author: string | null; revision: number; files: FileDelta[] }[];
}
export type Fragment = {
  id: string; revision: number; callId: string; attemptId: string | null; ticketId: string | null;
  member: string | null; specRev: number | null; seq: number; files: FileDelta[];
  prerequisites: string[]; status: 'eligible' | 'generated' | 'failed' | 'unauthorized' | 'unknown';
};

type Tree = Map<string, TreeEntry>;
type Step = { fragment: Fragment; offsets: Map<string, number[]> };
export interface ContributionObjects { read(entry: TreeEntry): Buffer; write(bytes: Buffer): string; }
const hash = /^[0-9a-f]{64}$/;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
// Non-ASCII authorization uses the exact spelling; JavaScript does not implement CompareStringOrdinal.
const pathKey = (path: string) => path.replace(/[A-Z]/g, letter => letter.toLowerCase());
export function coversPath(scope: string, path: string): boolean {
  const a = pathKey(scope), b = pathKey(path);
  return a === b || b.startsWith(`${a}/`);
}
export const relatedPaths = (a: string, b: string) => coversPath(a, b) || coversPath(b, a);

export function contributionObjects(root: string): ContributionObjects {
  const dir = join(safeControl(root, false), 'objects');
  let writer: ((bytes: Buffer) => string) | undefined;
  function read(entry: TreeEntry): Buffer {
    if (!entry.object || !hash.test(entry.object)) throw new Error(`Invalid workspace object for ${entry.path}`);
    const bytes = readFileSync(join(dir, entry.object));
    if (bytes.length !== entry.size || digest(bytes) !== entry.object) throw new Error(`Corrupt workspace object: ${entry.object}`);
    return bytes;
  }
  return { read, write(bytes: Buffer) { return (writer ??= objectWriter(root))(bytes); } };
}

function same(a: TreeEntry | undefined | null, b: TreeEntry | undefined | null) {
  if (!a || !b) return !a && !b;
  return a.path === b.path && a.mode === b.mode && a.size === b.size && a.object === b.object &&
    (a.fileId === undefined || b.fileId === undefined || a.fileId === b.fileId);
}

export function overlayTree(baseline: readonly TreeEntry[], overlay: readonly TreeEntry[]): Tree {
  const tree = new Map(baseline.map(entry => [entry.path, entry]));
  for (const entry of overlay) {
    checkPath(entry.path);
    if (isControl(entry.path)) throw new Error(`Control path in workspace ${entry.path}`);
    if (!entry.mode) tree.delete(entry.path);
  }
  for (const entry of overlay) if (entry.mode) tree.set(entry.path, entry);
  validateTree(tree);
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

export function treeDeltas(before: Tree, after: Tree, journal: readonly TreeEntry[] = []): FileDelta[] {
  const files: FileDelta[] = [];
  const removed = new Map(journal.filter(entry => !entry.mode).map(entry => [entry.path, entry]));
  for (const [path, from] of before) {
    const to = after.get(path);
    const baseFileId = from.baseFileId ?? to?.baseFileId ?? removed.get(path)?.baseFileId ?? removed.get(path)?.fileId;
    const original = from.fileId === undefined && baseFileId ? { ...from, fileId: baseFileId } : from;
    const current = to && to.fileId === undefined && baseFileId ? { ...to, fileId: baseFileId } : to;
    if (!same(original, current)) files.push({ path, before: original, after: current ?? null });
  }
  for (const [path, to] of after) if (!before.has(path)) files.push({ path, before: null, after: to });
  return files.sort(order);
}

export function portableDelta(before: Tree, after: Tree): TreeEntry[] {
  const rebuilt = new Set<string>();
  const changes: TreeEntry[] = treeDeltas(before, after).map(file => {
    if (file.before?.mode === directoryMode && file.after?.mode === directoryMode) rebuilt.add(file.path);
    return file.after ?? { path: file.path, mode: 0, object: null, size: 0, fileId: file.before?.fileId };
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

function narrowed(before: Buffer, after: Buffer, start: number, end: number, outputStart: number, outputEnd: number): Span | undefined {
  let prefix = 0, suffix = 0;
  const size = Math.min(end - start, outputEnd - outputStart);
  while (prefix < size && before[start + prefix] === after[outputStart + prefix]) prefix++;
  if (prefix === end - start && prefix === outputEnd - outputStart) return;
  while (prefix && (continuation(before[start + prefix]) || continuation(after[outputStart + prefix]))) prefix--;
  while (prefix + suffix < size && before[end - 1 - suffix] === after[outputEnd - 1 - suffix]) suffix++;
  while (suffix && (continuation(before[end - suffix]) || continuation(after[outputEnd - suffix]))) suffix--;
  return { start: start + prefix, end: end - suffix, outputStart: outputStart + prefix, outputEnd: outputEnd - suffix };
}

function indelEnvelope(span: Span, before: Buffer, after: Buffer): Span {
  const { start, end, outputStart, outputEnd } = span;
  if (start !== end && outputStart !== outputEnd) return span;
  const insertion = start === end;
  const bytes = insertion ? after : before;
  const from = insertion ? outputStart : start;
  const to = insertion ? outputEnd : end;
  let left = 0, right = 0;
  const maxLeft = Math.min(start, outputStart);
  const maxRight = Math.min(before.length - end, after.length - outputEnd);
  // A repeated byte permits the same insertion/deletion to slide. Protect every possible coordinate.
  while (left < maxLeft && bytes[from - left - 1] === bytes[to - left - 1]) left++;
  while (right < maxRight && bytes[from + right] === bytes[to + right]) right++;
  while (left < maxLeft && (continuation(before[start - left]) || continuation(after[outputStart - left]))) left++;
  while (right < maxRight && (continuation(before[end + right]) || continuation(after[outputEnd + right]))) right++;
  return { start: start - left, end: end + right, outputStart: outputStart - left, outputEnd: outputEnd + right };
}

export function describeDelta(file: FileDelta, objects: ContributionObjects): FileDelta {
  const { before, after } = file;
  if (!before?.object || !after?.object || before.object === after.object || before.mode !== after.mode ||
    before.fileId !== after.fileId) return file;
  // Bound diff work and memory; opaque replacements still replay as atomic edits.
  if (Math.max(before.size, after.size) > 2 * 1024 * 1024) return file;
  const a = objects.read(before), b = objects.read(after);
  const old = text(a), next = text(b);
  if (old === undefined || next === undefined) return file;
  const A = lines(old), B = lines(next);
  let start = 0, endA = A.length, endB = B.length;
  if ((endA + 1) * (endB + 1) > 240_000) {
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
  const width = endB - start + 1;
  const cells = (endA - start + 1) * width;
  if (cells > 240_000) return file;
  const lcs = new Uint16Array(cells);
  // Encode the first matched pair; different optimal pairs are ambiguous even if the text is identical.
  const first = new Int32Array(cells);
  for (let i = endA - 1; i >= start; i--) for (let j = endB - 1; j >= start; j--) {
    const at = (i - start) * width + j - start, down = at + width, right = at + 1, diagonal = down + 1;
    if (A[i] === B[j]) {
      const length = lcs[diagonal]! + 1;
      lcs[at] = length;
      first[at] = first[diagonal]! < 0 || lcs[down] === length || lcs[right] === length ? -1 : at + 1;
    } else {
      const below = lcs[down]!, side = lcs[right]!;
      lcs[at] = Math.max(below, side);
      first[at] = below > side ? first[down]! : side > below ? first[right]! :
        first[down] === first[right] ? first[down]! : -1;
    }
  }
  if (first[0]! < 0) return file;
  const x = ends(A), y = ends(B);
  const spans: Span[] = [];
  const append = (a0: number, a1: number, b0: number, b1: number) => {
    const edit = narrowed(a, b, x[a0]!, x[a1]!, y[b0]!, y[b1]!);
    if (edit) spans.push(indelEnvelope(edit, a, b));
  };
  let startA = start, startB = start;
  for (let pair = first[0]!; pair > 0; pair = first[(startA - start) * width + startB - start]!) {
    const i = start + Math.floor((pair - 1) / width), j = start + (pair - 1) % width;
    append(startA, i, startB, j);
    startA = i + 1;
    startB = j + 1;
  }
  append(startA, endA, startB, endB);
  if (spans.some((span, i) => i > 0 && (spans[i - 1]!.end > span.start || spans[i - 1]!.outputEnd > span.outputStart))) return file;
  return { ...file, spans };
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
const width = (span: Span) => span.end - span.start;
const inserted = (span: Span) => span.outputEnd - span.outputStart;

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
        if (end <= low && (start < low || end > start)) shiftA[i]! += inserted(right) - width(right);
        else if (start >= high && (start > high || end > start)) shiftB[j]! -= inserted(left) - width(left);
        else return null;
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
      (current.fileId && file.before.fileId && current.fileId !== file.before.fileId)) {
      throw new Error(`REPLAY_MISMATCH: ${edit.fragment.id} at ${file.path}`);
    }
    const before = objects.read(file.before), after = objects.read(file.after);
    const bytes = current.object === file.before.object ? before : objects.read(current);
    const positions = offsets(edit, file);
    const parts: Buffer[] = [];
    const spans: Span[] = [];
    let seek = 0, size = bytes.length;
    for (const [i, span] of file.spans.entries()) {
      const at = positions[i]!, end = at + width(span);
      if (at < seek || end > bytes.length || !bytes.subarray(at, end).equals(before.subarray(span.start, span.end))) {
        throw new Error(`REPLAY_MISMATCH: ${edit.fragment.id} has a different preimage at ${file.path}:${at}`);
      }
      parts.push(bytes.subarray(seek, at), after.subarray(span.outputStart, span.outputEnd));
      const outputStart = at + size - bytes.length;
      spans.push({ start: at, end, outputStart, outputEnd: outputStart + inserted(span) });
      seek = end;
      size += inserted(span) - width(span);
    }
    parts.push(bytes.subarray(seek));
    const result = Buffer.concat(parts, size);
    if (text(result) === undefined) throw new Error(`REPLAY_MISMATCH: text edits produce invalid content at ${file.path}`);
    updates.push({ path: file.path, before: current, after: { ...file.after, size, object: objects.write(result) }, spans });
  }
  for (const { path, after } of updates) if (after) tree.set(path, after); else tree.delete(path);
  return updates;
}

function treeHash(tree: Tree) {
  return digest(JSON.stringify([...tree.values()].sort(order).map(entry => [entry.path, entry.mode, entry.object, entry.size, entry.fileId ?? null])));
}

export function proveReplay(base: Tree, work: Tree, fragments: readonly Fragment[], selected: ReadonlySet<string>, objects: ContributionObjects): ReplayProof {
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
  for (let i = 0; i < selectedCount; i++) apply(candidate, ordered[i]!, objects);
  validateTree(candidate);
  const restored = new Map(candidate);
  const remainder: ReplayProof['remainder'] = [];
  for (let i = selectedCount; i < ordered.length; i++) {
    const edit = ordered[i]!, { fragment } = edit;
    remainder.push({ id: fragment.id, author: fragment.attemptId, revision: fragment.revision, files: apply(restored, edit, objects) });
  }
  if (treeDeltas(restored, work).length) throw new Error('REPLAY_MISMATCH: the candidate and unselected fragments do not reconstruct the checkpoint.');
  return { changes: portableDelta(base, candidate), candidateTree: treeHash(candidate), workTree: treeHash(work),
    inputTree: treeHash(base), remainder };
}
