import { clipSpan, diffSpans, inheritBaselineIdentities, pathKey, treeDeltas,
  type ContributionObjects, type FileDelta, type Span, type Tree, type TreeEntry } from './contribution-replay.ts';
import type { MergeConflict } from './merge.ts';

function overlaps(a: Span, b: Span): boolean {
  if (a.start !== a.end && b.start !== b.end) return a.start < b.end && b.start < a.end;
  if (a.start === a.end && b.start === b.end) return a.start === b.start;
  const [point, range] = a.start === a.end ? [a, b] : [b, a];
  return point.start > range.start && point.start < range.end ||
    range.ambiguous === true && point.start >= range.start && point.start <= range.end;
}

function independentBytes(file: FileDelta, reserved: readonly Span[], objects: ContributionObjects) {
  const { before, after } = file;
  if (!before?.object || !after?.object || before.mode !== after.mode || before.fileId !== after.fileId) return;
  const base = objects.read(before), target = objects.read(after);
  const spans = diffSpans(base, target);
  if (!Array.isArray(spans) || !spans.length) return;
  const parts: Buffer[] = [];
  let offset = 0;
  for (const span of spans) {
    if (reserved.some(range => range.start === range.end && overlaps(range, span))) continue;
    const blocked = reserved.filter(range => overlaps(range, span));
    const cuts = blocked.length ? [...new Set([span.start, span.end, ...blocked.flatMap(({ start, end }) =>
      [start, end].filter(point => span.start < point && point < span.end))])].sort((a, b) => a - b) : undefined;
    const keep = (piece: Span) => {
      parts.push(base.subarray(offset, piece.start), target.subarray(piece.outputStart, piece.outputEnd));
      offset = piece.end;
    };
    if (!cuts) keep(span);
    else if (span.start !== span.end) for (let i = 1; i < cuts.length; i++) {
      const start = cuts[i - 1]!, end = cuts[i]!;
      if (blocked.some(range => overlaps(range, { ...span, start, end }))) continue;
      const piece = clipSpan(base, target, span, start, end);
      if (piece) keep(piece);
    }
  }
  if (!parts.length) return;
  parts.push(base.subarray(offset));
  const bytes = Buffer.concat(parts);
  return { ...before, object: objects.write(bytes), size: bytes.length };
}

function matches(a: TreeEntry | null, b: TreeEntry | null) {
  return a && b && a.path === b.path && a.mode === b.mode && a.object === b.object && a.size === b.size &&
    (!a.fileId || !b.fileId || a.fileId === b.fileId);
}

/** Keep disputed input at its common preimage while advancing unrelated input.
 * A caller must still prove that the original author chain replays onto this tree. */
export function independentTarget(base: Tree, target: Tree, conflicts: readonly MergeConflict[], objects: ContributionObjects,
  ranges = true): Tree | undefined {
  if (conflicts.some(conflict => conflict.kind === 'replay' || !conflict.paths.length)) return;
  const changes = treeDeltas(base, target);
  const exact = new Map<string, FileDelta[]>();
  const descendants = new Map<string, FileDelta[]>();
  const identities = new Map<string, FileDelta[]>();
  function add(index: Map<string, FileDelta[]>, key: string, file: FileDelta) {
    const files = index.get(key);
    if (files) files.push(file); else index.set(key, [file]);
  }
  const parent = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
  for (const file of changes) {
    const key = pathKey(file.path);
    add(exact, key, file);
    for (let path = key; path; path = parent(path)) add(descendants, path, file);
    if (file.before?.fileId) add(identities, file.before.fileId, file);
    if (file.after?.fileId && file.after.fileId !== file.before?.fileId) add(identities, file.after.fileId, file);
  }
  const blocked = new Set<FileDelta>();
  const namespace = new Set<FileDelta>();
  const paths = new Set<string>();
  const rangesByPath = new Map<string, MergeConflict[]>();
  function reservePath(path: string, whole = false) {
    const key = pathKey(path);
    if (whole) for (const file of exact.get(key) ?? []) namespace.add(file);
    if (paths.has(key)) return;
    paths.add(key);
    for (const file of descendants.get(key) ?? []) {
      blocked.add(file);
      if (pathKey(file.path) !== key) namespace.add(file);
    }
    for (let ancestor = parent(key); ancestor; ancestor = parent(ancestor)) for (const file of exact.get(ancestor) ?? []) {
      blocked.add(file);
      namespace.add(file);
    }
  }
  function reserveId(id: string | undefined) {
    if (!id) return;
    const files = identities.get(id);
    if (!files) return;
    for (const file of files) {
      blocked.add(file);
      if (files.length > 1) namespace.add(file);
    }
    identities.delete(id);
  }
  for (const conflict of conflicts) {
    for (const path of conflict.paths) reservePath(path, conflict.paths.length > 1);
    for (const id of [conflict.fileId, conflict.base?.fileId, conflict.ours?.fileId, conflict.theirs?.fileId]) reserveId(id);
    if (conflict.paths.length === 1) {
      const key = pathKey(conflict.paths[0]!);
      const samePath = rangesByPath.get(key);
      if (samePath) samePath.push(conflict); else rangesByPath.set(key, [conflict]);
    }
  }
  // Set iteration includes newly discovered move endpoints, ancestors and
  // descendants; a changed namespace must move or stay pending as one unit.
  for (const file of blocked) {
    reservePath(file.path);
    reserveId(file.before?.fileId);
    reserveId(file.after?.fileId);
  }
  let partial: Tree | undefined;
  for (const file of changes) {
    let after = file.after;
    if (blocked.has(file)) {
      if (!ranges || namespace.has(file)) continue;
      const key = pathKey(file.path);
      const local = rangesByPath.get(key);
      // Coordinates belong to the compared preimage/postimage, not merely
      // to a matching name or to the old base of an earlier replay step.
      if (!local?.length || !local.every(conflict => conflict.kind === 'overlap' &&
        matches(conflict.base, file.before) && matches(conflict.theirs, file.after) &&
        conflict.coordinates?.length && conflict.coordinates.every(pair => pair.theirs))) continue;
      after = independentBytes(file, local.flatMap(conflict => conflict.coordinates!.map(pair => pair.theirs!)), objects) ?? null;
      if (!after) continue;
    }
    partial ??= new Map(base);
    if (after) partial.set(file.path, after); else partial.delete(file.path);
  }
  if (partial) inheritBaselineIdentities(partial, base, target);
  return partial;
}
