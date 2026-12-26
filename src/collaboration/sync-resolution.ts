import guidance from '../../prompts/guidance.json';
import { interpolate } from '../resources/prompts.ts';
import { ContributionError } from '../workspace/checkpoints.ts';
import { coversPath, describeDelta, diffSpans, fragmentPrerequisites, inheritBaselineIdentities, proveReplay, provenSpans, treeDeltas,
  type ContributionObjects, type FileDelta, type Fragment, type Span, type Tree, type TreeEntry } from './contribution-replay.ts';
import { rebaseDrafts, type DraftRebase, type MergeConflict, type MergeOptions } from './merge.ts';

export type SyncChoice = 'mainline' | 'local' | 'custom';
export interface ResolvedSlot {
  conflictId: string;
  conflict: MergeConflict;
  choice: SyncChoice;
  replacements?: readonly string[];
  fragment: Pick<Fragment, 'attemptId' | 'ticketId' | 'member' | 'specRev' | 'seq' | 'id' | 'callId'>;
}

type Range = { start: number; end: number };
type Slot = { base: Range; ours: Range; target: Range };
type Lens = { conflict: MergeConflict; slots: Slot[]; base: Buffer; resolution: ResolvedSlot;
  local: Map<string, (Buffer | undefined)[]>; live: Buffer[]; position: Range[]; normalizedTarget: TreeEntry };

const failure = (conflict: MergeConflict, why: string): never => {
  throw new ContributionError('UNPROVED_RESOLUTION', `${conflict.path}: ${why}`);
};
const shift = (span: Span) => span.outputEnd - span.outputStart - span.end + span.start;
const sameBytes = (a: TreeEntry | null | undefined, b: TreeEntry | null | undefined) =>
  a?.mode === b?.mode && a?.object === b?.object && a?.size === b?.size;
const slice = (bytes: Buffer, r: Range) => bytes.subarray(r.start, r.end);

function scatter(bytes: Buffer, ranges: readonly Range[], values: readonly Buffer[]) {
  const parts: Buffer[] = [];
  let offset = 0;
  for (const [i, range] of ranges.entries()) {
    if (range.start < offset || range.end < range.start || range.end > bytes.length) throw new Error('Invalid conflict coordinates.');
    parts.push(bytes.subarray(offset, range.start), values[i]!);
    offset = range.end;
  }
  parts.push(bytes.subarray(offset));
  return Buffer.concat(parts);
}

function positions(ranges: readonly Range[], values: readonly Buffer[]): Range[] {
  let delta = 0;
  return ranges.map((r, i) => {
    const next = { start: r.start + delta, end: r.start + delta + values[i]!.length };
    delta += values[i]!.length - r.end + r.start;
    return next;
  });
}

function slotsFor(conflict: MergeConflict, base: Buffer, ours: Buffer, target: Buffer): Slot[] {
  if (!conflict.coordinates?.length) return [{ base: { start: 0, end: base.length }, ours: { start: 0, end: ours.length },
    target: { start: 0, end: target.length } }];
  const groups = conflict.coordinates.map(({ ours, theirs }) => {
    if (!ours || !theirs) return failure(conflict, 'The comparison did not prove both sides of the disputed range.');
    return { start: Math.min(ours.start, theirs.start), end: Math.max(ours.end, theirs.end), ours: [ours], target: [theirs] };
  }).sort((a, b) => a.start - b.start || a.end - b.end);
  const joined: typeof groups = [];
  for (const group of groups) {
    const prior = joined.at(-1);
    if (prior && group.start <= prior.end) {
      prior.end = Math.max(prior.end, group.end);
      prior.ours.push(...group.ours);
      prior.target.push(...group.target);
    } else joined.push(group);
  }
  return joined.map(({ start, end, ours, target }) => {
    const range = (spans: Span[]) => {
      const first = spans.reduce((a, b) => a.start <= b.start ? a : b);
      const last = spans.reduce((a, b) => a.end >= b.end ? a : b);
      return { start: first.outputStart - (first.start - start), end: last.outputEnd + (end - last.end) };
    };
    return { base: { start, end }, ours: range(ours), target: range(target) };
  });
}

// Move the slot boundaries through a proven operation. Edits that cross a confirmed
// boundary cannot be split or assigned a different author by a dispute decision.
function follow(ranges: readonly Range[], spans: readonly Span[], conflict: MergeConflict, inside: boolean) {
  return ranges.map(range => {
    let before = 0, within = 0;
    for (const span of spans) {
      if (inside && span.start >= range.start && span.end <= range.end) within += shift(span);
      else if (span.end <= range.start) before += shift(span);
      else if (span.start >= range.end) continue;
      else return failure(conflict, 'An operation crosses a confirmed range boundary.');
    }
    return { start: range.start + before, end: range.end + before + within };
  });
}

function fileSpans(file: FileDelta, before: Buffer, after: Buffer, conflict: MergeConflict, allowWhole: boolean) {
  if (file.spans && provenSpans(before, after, file.spans)) return file.spans;
  const spans = diffSpans(before, after);
  if (Array.isArray(spans)) return spans;
  if (allowWhole) return [{ start: 0, end: before.length, outputStart: 0, outputEnd: after.length }];
  return failure(conflict, 'A partially affected operation has no proven byte alignment.');
}

function bind(entry: TreeEntry, bytes: Buffer, objects: ContributionObjects): TreeEntry {
  const object = objects.write(bytes);
  return object === entry.object ? entry : { ...entry, object, size: bytes.length };
}

function replace(tree: Tree) {
  const result = new Map(tree);
  inheritBaselineIdentities(result, tree);
  return result;
}

function inDispute(conflict: MergeConflict, file: FileDelta) {
  return conflict.paths.some(scope => coversPath(scope, file.path)) || !!conflict.fileId &&
    (file.before?.fileId === conflict.fileId || file.after?.fileId === conflict.fileId);
}

/** Include earlier authors even if a later draft canceled their effect in this slot. */
export function affectedDecisionChanges(conflict: MergeConflict, fragments: readonly Fragment[], objects: ContributionObjects): string[] {
  const conservative = () => fragments.filter(fragment => fragment.files.some(file => inDispute(conflict, file)))
    .map(fragment => fragment.id);
  if (!conflict.base?.object || !conflict.ours?.object || !conflict.theirs?.object || conflict.paths.length !== 1) return conservative();
  const base = objects.read(conflict.base);
  const slots = slotsFor(conflict, base, objects.read(conflict.ours), objects.read(conflict.theirs));
  let ranges = slots.map(slot => slot.base);
  const affected: string[] = [];
  for (const fragment of fragments) {
    const file = fragment.files.find(file => file.path === conflict.path);
    if (!file) continue;
    if (!file.before?.object || !file.after?.object || file.before.fileId !== conflict.fileId || file.after.fileId !== conflict.fileId) return conservative();
    const before = objects.read(file.before), after = objects.read(file.after);
    let next: Range[];
    try { next = follow(ranges, fileSpans(file, before, after, conflict, !conflict.coordinates?.length), conflict, true); }
    catch (error) { if (error instanceof ContributionError) return conservative(); throw error; }
    if (next.some((range, i) => !slice(after, range).equals(slice(before, ranges[i]!)))) affected.push(fragment.id);
    ranges = next;
  }
  return affected;
}

/** Verify the complete resolved draft projection, not just the files with decisions. */
export function rebaseResolvedDrafts(base: Tree, work: Tree, target: Tree, fragments: readonly Fragment[],
  resolutions: readonly ResolvedSlot[], objects: ContributionObjects, options: MergeOptions): DraftRebase {
  const lenses = new Map<string, Lens>();
  const normalizedWork = replace(work), normalizedTarget = replace(target);
  const discard = new Set<string>();
  const disputed = new Set<string>();
  proveReplay(base, work, fragments, new Set(), objects);
  for (const resolution of resolutions) {
    const { conflict } = resolution;
    const { base: from, ours, theirs, path, fileId } = conflict;
    if (!from?.object || !ours?.object || !theirs?.object || !fileId || conflict.paths.length !== 1 ||
      ours.fileId !== fileId || (theirs.fileId ?? theirs.baseFileId) !== fileId || from.mode !== ours.mode || from.mode !== theirs.mode ||
      lenses.has(path) || !sameBytes(base.get(path), from) || !sameBytes(work.get(path), ours) || !sameBytes(target.get(path), theirs)) {
      if (resolution.choice !== 'mainline' || !['delete-modify', 'move', 'occupied', 'authority'].includes(conflict.kind)) return failure(conflict,
        'The chosen resolution has no proved destination; repair the structural change before syncing.');
      // For a namespace dispute, only the affected paths may be restored to the
      // base. Any remaining draft that needs the old structure must still replay.
      for (const draft of fragments) for (const file of draft.files) if (inDispute(conflict, file)) {
        discard.add(file.path);
        disputed.add(draft.id);
      }
      continue;
    }
    const source = objects.read(from), local = objects.read(ours), incoming = objects.read(theirs);
    const slots = slotsFor(conflict, source, local, incoming);
    if (resolution.choice === 'custom' && resolution.replacements?.length !== slots.length) {
      return failure(conflict, interpolate(guidance.replaceRanges, { count: String(slots.length) }));
    }
    const placeholders = slots.map(slot => slice(source, slot.base));
    const fromTarget = slots.map(slot => slot.target);
    const projected = bind(theirs, scatter(incoming, fromTarget, placeholders), objects);
    normalizedTarget.set(path, projected);
    normalizedWork.set(path, bind(ours, scatter(local, slots.map(slot => slot.ours), placeholders), objects));
    lenses.set(path, { conflict, slots, base: source, resolution, local: new Map(),
      live: fromTarget.map(r => slice(incoming, r)), position: positions(fromTarget, placeholders), normalizedTarget: projected });
  }

  for (const path of discard) {
    if (lenses.has(path)) return failure(lenses.get(path)!.conflict, 'A namespace and byte decision both claim this path.');
    const from = base.get(path);
    if (from) normalizedWork.set(path, from); else normalizedWork.delete(path);
  }
  const normalizedSteps: Fragment[] = [];
  const originalPositions = new Map([...lenses].map(([path, lens]) => [path, lens.slots.map(slot => slot.base)]));
  for (const fragment of fragments) {
    const files: FileDelta[] = [];
    for (const file of fragment.files) {
      if (discard.has(file.path)) continue;
      const lens = lenses.get(file.path);
      if (!lens) { files.push(file); continue; }
      const { conflict, slots } = lens;
      if (!file.before?.object || !file.after?.object || file.before.fileId !== conflict.fileId || file.after.fileId !== conflict.fileId ||
        file.before.mode !== file.after.mode) return failure(conflict, 'An old operation changes the disputed file identity or mode.');
      const before = objects.read(file.before), after = objects.read(file.after);
      const ranges = originalPositions.get(file.path)!;
      const whole = !conflict.coordinates?.length;
      const next = follow(ranges, fileSpans(file, before, after, conflict, whole), conflict, true);
      const changed = next.map(r => slice(after, r));
      const effect = changed.map((part, i) => part.equals(slice(before, ranges[i]!)) ? undefined : part);
      if (effect.some(part => part !== undefined)) {
        disputed.add(fragment.id);
        if (lens.resolution.choice === 'local') lens.local.set(fragment.id, effect);
      }
      originalPositions.set(file.path, next);
      const placeholders = slots.map(slot => slice(lens.base, slot.base));
      const a = bind(file.before, scatter(before, ranges, placeholders), objects);
      const b = bind(file.after, scatter(after, next, placeholders), objects);
      if (!sameBytes(a, b)) files.push(describeDelta({ path: file.path, before: a, after: b }, objects));
    }
    if (files.length) normalizedSteps.push({ ...fragment, files });
  }
  for (const [path, lens] of lenses) {
    const projected = originalPositions.get(path)!;
    if (projected.some((r, i) => r.start !== lens.slots[i]!.ours.start || r.end !== lens.slots[i]!.ours.end)) {
      return failure(lens.conflict, 'The confirmed range does not match the operation history.');
    }
  }

  const masked = rebaseDrafts(base, normalizedWork, normalizedTarget, normalizedSteps, objects, options);
  if (masked.conflicts.length) return masked;
  const byFragment = new Map(masked.fragments.map(fragment => [fragment.id, fragment]));
  const rebased = replace(target);
  const pending: Fragment[] = [], retired = new Set<string>();
  function append(fragment: Fragment, files: FileDelta[]) {
    if (!files.length) { retired.add(fragment.id); return; }
    const next = { ...fragment, files };
    next.prerequisites = [...new Set([...fragment.prerequisites.filter(id => !retired.has(id)), ...fragmentPrerequisites(pending, next)])];
    for (const file of files) { if (file.after) rebased.set(file.path, file.after); else rebased.delete(file.path); }
    pending.push(next);
  }
  for (const fragment of fragments) {
    const step = byFragment.get(fragment.id);
    const files = step?.files.filter(file => !lenses.has(file.path)) ?? [];
    for (const file of fragment.files) {
      const lens = lenses.get(file.path);
      if (!lens) continue;
      const normalized = step?.files.find(delta => delta.path === file.path);
      const local = lens.local.get(fragment.id);
      if (!normalized && !local) continue;
      const before = rebased.get(file.path)!;
      let view = lens.normalizedTarget;
      if (normalized?.before && normalized.after) {
        view = normalized.after;
        lens.position = follow(lens.position, fileSpans(normalized, objects.read(normalized.before), objects.read(view), lens.conflict, false),
          lens.conflict, false);
        lens.normalizedTarget = view;
      }
      if (local) local.forEach((part, i) => { if (part) lens.live[i] = part; });
      const next = bind(before, scatter(objects.read(view), lens.position, lens.live), objects);
      if (!sameBytes(before, next)) files.push(describeDelta({ path: file.path, before, after: next }, objects));
    }
    append(step ?? fragment, files);
  }
  for (const [path, lens] of lenses) {
    if (lens.resolution.choice !== 'custom') continue;
    const before = rebased.get(path)!;
    const replacement = lens.resolution.replacements!.map(text => Buffer.from(text, 'utf8'));
    const after = bind(before, scatter(objects.read(lens.normalizedTarget), lens.position, replacement), objects);
    if (!sameBytes(before, after)) append({ ...lens.resolution.fragment, revision: 1, status: 'eligible', files: [], prerequisites: [] },
      [describeDelta({ path, before, after }, objects)]);
  }
  proveReplay(target, rebased, pending, new Set(), objects);
  // Retire authored decisions as decisions, not as independently equivalent effects.
  return { ...masked, tree: rebased, files: treeDeltas(target, rebased), fragments: pending,
    equivalent: masked.equivalent.filter(id => !disputed.has(id)) };
}
