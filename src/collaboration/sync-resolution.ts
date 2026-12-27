import { clipSpan, describeDelta, inheritBaselineIdentities, relatedPaths, treeDeltas,
  type ContributionObjects, type FileDelta, type Span, type Tree } from './contribution-replay.ts';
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
  const { spans } = describeDelta(file, objects);
  if (!spans?.length) return;
  const base = objects.read(before), target = objects.read(after);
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

/** Keep disputed input at its common preimage while advancing unrelated input.
 * A caller must still prove that the original author chain replays onto this tree. */
export function independentTarget(base: Tree, target: Tree, conflicts: readonly MergeConflict[], objects: ContributionObjects,
  ranges = true): Tree | undefined {
  if (conflicts.some(conflict => conflict.kind === 'replay' || !conflict.paths.length)) return;
  const changes = treeDeltas(base, target);
  const reserved = new Set(conflicts.flatMap(conflict => conflict.paths));
  const identities = new Set(conflicts.flatMap(conflict => [conflict.fileId, conflict.base?.fileId, conflict.ours?.fileId, conflict.theirs?.fileId])
    .filter((id): id is string => id !== undefined));
  const blocked = new Set<FileDelta>();
  // Keep both ends of a move together. Iterate until every affected parent,
  // descendant and counterpart is retained as a single namespace.
  for (;;) {
    let grew = false;
    for (const file of changes) {
      if (blocked.has(file)) continue;
      const ids = [file.before?.fileId, file.after?.fileId];
      let related = ids.some(id => id && identities.has(id));
      if (!related) for (const path of reserved) if (relatedPaths(path, file.path)) { related = true; break; }
      if (!related) continue;
      blocked.add(file);
      reserved.add(file.path);
      for (const id of ids) if (id) identities.add(id);
      grew = true;
    }
    if (!grew) break;
  }
  let partial: Tree | undefined;
  for (const file of changes) {
    let after = file.after;
    if (blocked.has(file)) {
      if (!ranges) continue;
      const local = conflicts.filter(conflict => conflict.paths.some(path => relatedPaths(file.path, path)));
      if (!local.length || !local.every(conflict => conflict.kind === 'overlap' && conflict.paths.length === 1 &&
        conflict.paths[0] === file.path && conflict.coordinates?.length && conflict.coordinates.every(pair => pair.theirs))) continue;
      after = independentBytes(file, local.flatMap(conflict => conflict.coordinates!.map(pair => pair.theirs!)), objects) ?? null;
      if (!after) continue;
    }
    partial ??= new Map(base);
    if (after) partial.set(file.path, after); else partial.delete(file.path);
  }
  if (partial) inheritBaselineIdentities(partial, base, target);
  return partial;
}
