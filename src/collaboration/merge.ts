import { directoryMode } from '../baseline/baseline-files.ts';
import { checkPath, isControl } from '../baseline/baseline-git.ts';
import { openWindowsNameOrder } from '../workspace/windows-names.ts';
import { baselineIdentities, clipSpan, composeSpans, diffSpans, fragmentPrerequisites, inheritBaselineIdentities,
  inheritBaselineIdentitiesFrom, inserted, mergeContent, pathKey, provenSpans, refineSpans, textComparisonLimit, treeDeltas, width,
  type ContributionObjects, type FileDelta, type Fragment, type Span, type Tree,
  type TreeEntry } from './contribution-replay.ts';

export type MergeContributor = Pick<Fragment, 'id' | 'attemptId' | 'ticketId' | 'member' | 'specRev' | 'revision' | 'seq' | 'callId'> & {
  side: 'ours' | 'theirs'; changeId: string; paths: string[]; spans?: Span[];
};
export type MergeConflict = {
  kind: 'identity' | 'delete-modify' | 'move' | 'occupied' | 'structure' | 'overlap' | 'binary' | 'ambiguous' | 'budget' | 'authority' | 'replay';
  reason: string; path: string; paths: string[]; fileId?: string; spans?: Span[];
  coordinates?: { ours?: Span; theirs?: Span }[];
  realInput?: { previousRev: string; revision: string };
  base: TreeEntry | null; ours: TreeEntry | null; theirs: TreeEntry | null; contributors: MergeContributor[];
};
export type MergeProvenance = {
  fileId?: string; path: string; fromPath: string; toPath: string; paths: string[]; oursPaths: string[]; theirsPaths: string[];
  writes: { path: string; establishedParentId?: string; beforeParentId?: string; afterParentId?: string }[];
  contributors: MergeContributor[];
};
/** Relocating a draft must not cross a replacement of its destination directory. */
export function keepsParentIdentity({ writes }: MergeProvenance): boolean {
  return writes.every(({ establishedParentId, beforeParentId, afterParentId }) =>
    (!establishedParentId || !beforeParentId || establishedParentId === beforeParentId) &&
    (!beforeParentId || !afterParentId || beforeParentId === afterParentId));
}
export type MergeOptions = {
  ours?: readonly Fragment[]; theirs?: readonly Fragment[];
  oursSpans?: ReadonlyMap<string, readonly Span[]>;
  // True is for independently verified real input, never for a mixed virtual tree.
  preferTheirs?: true | ((fragment: Fragment) => boolean);
  authorize?: (fragment: Fragment, write: MergeProvenance) => boolean;
  // Include entry and origin changes that do not become physical writes.
  mappingPaths?: Set<string>;
};

type BranchMergeOptions = Pick<MergeOptions, 'mappingPaths'> & {
  physicalPaths?: boolean;
  // Output only: successful virtual joins, from the source provider ID to the target's.
  joinedDirectories?: Map<string, string>;
  resolveRanges?: (path: string) => readonly Interval[] | undefined;
};
export type MergeResult = {
  tree: Tree; files: FileDelta[]; conflicts: MergeConflict[]; provenance: MergeProvenance[];
};

type Side = 'ours' | 'theirs';
type Node = { entry: TreeEntry; parent: string; name: string; id?: string };
type Triple = { base?: Node; ours?: Node; theirs?: Node };
type Change = { fragment: Fragment; file: FileDelta };
type Lineage = Map<string, Change[]>;
type Interval = { start: number; end: number };
type Displacement = { masks: Map<string, Span[]>; authors: Set<string>; attachedPaths: Set<string> };

const idKey = (id: string) => `id:${id}`;
const unique = (values: Iterable<string>) => [...new Set(values)];
const dir = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
const equalBytes = (a: TreeEntry, b: TreeEntry) => a.object === b.object && a.size === b.size;
const equalEntry = (a: TreeEntry, b: TreeEntry) => a.mode === b.mode && equalBytes(a, b);
const equalLocation = (a: Node, b: Node) => a.parent === b.parent && a.name === b.name;
const unchanged = (a: Node, b: Node) => equalLocation(a, b) && equalEntry(a.entry, b.entry);

function namespaceKeys(trees: readonly Tree[]): (path: string) => string {
  if (process.platform !== 'win32') return pathKey;
  let unicode = false;
  for (const tree of trees) {
    for (const path of tree.keys()) if (/[^\x00-\x7f]/.test(path)) { unicode = true; break; }
    if (unicode) break;
  }
  if (!unicode) return pathKey;
  const names = new Map<string, string>();
  for (const tree of trees) for (const path of tree.keys()) {
    const name = path.slice(path.lastIndexOf('/') + 1);
    names.set(name, name);
  }
  // Result paths may combine parents and children from different sides. Make
  // equivalent *components* share a representative before assembling paths.
  const ordered = Array.from(names.keys(), name => ({ name, wide: Buffer.from(name, 'utf16le') }));
  const { compare, close } = openWindowsNameOrder();
  try {
    ordered.sort((a, b) => compare(a.wide, b.wide));
    let first = ordered[0]!;
    for (let i = 1; i < ordered.length; i++) {
      const name = ordered[i]!;
      if (compare(first.wide, name.wide) === 0) names.set(name.name, first.name);
      else first = name;
    }
  } finally { close(); }
  return path => path.split('/').map(component => names.get(component) ?? component).join('/');
}

function lineage(files: readonly Fragment[]): Lineage {
  const indexed: Lineage = new Map();
  for (const fragment of files) for (const file of fragment.files) {
    const keys = new Set([`path:${file.path}`]);
    for (const entry of [file.before, file.after]) if (entry?.fileId) keys.add(idKey(entry.fileId));
    const change = { fragment, file };
    for (const key of keys) {
      const changes = indexed.get(key);
      if (changes) changes.push(change);
      else indexed.set(key, [change]);
    }
  }
  return indexed;
}

function matchesImage(a: TreeEntry | undefined | null, b: TreeEntry | undefined | null): boolean {
  return a && b ? a.path === b.path && equalEntry(a, b) && (!a.fileId || !b.fileId || a.fileId === b.fileId) : !a && !b;
}

function supportingChanges(index: Lineage, base: Pick<Node, 'entry' | 'id'> | undefined, node: Pick<Node, 'entry' | 'id'> | undefined,
  complete = false): readonly Change[] {
  if (matchesImage(base?.entry, node?.entry)) return [];
  const id = node?.id ?? base?.id;
  const path = (node ?? base)!.entry.path;
  const changes = (id && index.get(idKey(id))) || index.get(`path:${path}`);
  if (!changes) return [];
  let tip = node?.entry;
  let first = changes.length;
  for (let i = changes.length; i > 0;) {
    const end = i;
    const { fragment } = changes[--i]!;
    while (i > 0 && changes[i - 1]!.fragment === fragment) i--;
    let before: TreeEntry | undefined, after: TreeEntry | undefined;
    for (let j = i; j < end; j++) {
      const { file } = changes[j]!;
      if (file.before && (!id || !file.before.fileId || file.before.fileId === id)) {
        if (before) return [];
        before = file.before;
      }
      if (file.after && (!id || !file.after.fileId || file.after.fileId === id)) {
        if (after) return [];
        after = file.after;
      }
    }
    if ((!before && !after) || !matchesImage(tip, after)) break;
    first = i;
    tip = before;
    if (matchesImage(tip, base?.entry)) return first ? changes.slice(first) : changes;
  }
  // A verified suffix can identify writes into a known final image. Absence
  // alone does not prove that an older deletion produced the current absence.
  return node && !complete ? changes.slice(first) : [];
}

// Start with coordinates in the side's final bytes and walk the proved suffix
// backwards. Replacing an earlier write carries its preimage author along.
function trace(side: Side, changes: readonly Change[], query?: Interval[], objects?: ContributionObjects): MergeContributor[] {
  const chain = new Map<string, MergeContributor>();
  let ranges = query;
  let opaque: Fragment | undefined;
  let budget = 16 * 1024 * 1024;
  for (let i = changes.length - 1; i >= 0; i--) {
    const { fragment, file } = changes[i]!;
    if (opaque && opaque !== fragment) break;
    let hits = file.spans;
    let before: Buffer | undefined, after: Buffer | undefined;
    if (ranges && !hits && file.before && file.after && file.before.path === file.after.path) {
      if (equalBytes(file.before, file.after)) continue;
      if (!objects || !file.before.object || !file.after.object || Math.max(file.before.size, file.after.size) > textComparisonLimit ||
          (budget -= file.before.size + file.after.size) < 0) break;
      before = objects.read(file.before);
      after = objects.read(file.after);
      const spans = diffSpans(before, after);
      // Opaque whole-file metadata does not identify an author of these bytes.
      if (!Array.isArray(spans)) break;
      hits = spans;
    }
    if (ranges && hits) {
      const spans = hits;
      const matches = new Set<Span>();
      const translated: Interval[] = [];
      let refined: Span[] | undefined;
      let attemptedRefinement = false;
      for (const range of ranges) {
        const point = range.start === range.end;
        let shift = 0, last = -1;
        let start: number | undefined, end: number | undefined;
        for (const span of spans) {
          const lo = span.outputStart, hi = span.outputEnd;
          if (lo > range.end) break;
          if (hi < range.start || hi === range.start && hi !== lo && (!point || !span.ambiguous)) {
            shift = span.end - hi;
            continue;
          }
          if (lo === range.end && hi !== lo && (!point || !span.ambiguous)) break;
          let hit = span;
          if (!span.ambiguous && inserted(span) && (lo < range.start || hi > range.end) &&
              objects && file.before?.object && file.after?.object) {
            if (!attemptedRefinement) {
              attemptedRefinement = true;
              if (!before && Math.max(file.before.size, file.after.size) <= textComparisonLimit &&
                  (budget -= file.before.size + file.after.size) >= 0) {
                before = objects.read(file.before);
                after = objects.read(file.after);
              }
              if (before && after) refined = refineSpans(before, after, spans);
            }
            if (before && after && refined?.some(unit => unit.start === span.start && unit.end === span.end &&
                unit.outputStart === lo && unit.outputEnd === hi && !unit.ambiguous)) {
              const inverse = clipSpan(after, before, { start: lo, end: hi, outputStart: span.start, outputEnd: span.end },
                Math.max(lo, range.start), Math.min(hi, range.end));
              if (inverse) hit = { start: inverse.outputStart, end: inverse.outputEnd, outputStart: inverse.start, outputEnd: inverse.end };
            }
          }
          matches.add(hit);
          start ??= range.start < lo ? range.start + shift : hit.start;
          end = hit.end;
          last = hi;
          shift = span.end - hi;
        }
        translated.push({ start: start ?? range.start + shift, end: end !== undefined && range.end <= last ? end : range.end + shift });
      }
      hits = [...matches];
      ranges = translated;
      if (!hits.length) continue;
    } else if (ranges) {
      // The add and remove of an identity can sort in either path order.
      // A move (or mode change) with unchanged bytes preserves coordinates.
      const paired = [changes[i - 1], changes[i + 1]].find(change => change?.fragment === fragment &&
        (!file.before ? change.file.before?.fileId === file.after?.fileId : !file.after && change.file.after?.fileId === file.before?.fileId));
      const before = file.before ?? paired?.file.before;
      const after = file.after ?? paired?.file.after;
      if (!before || !after || !equalBytes(before, after)) {
        // The changed image is attributable, but its older byte coordinates
        // cannot be used to identify an earlier author of this range.
        opaque = fragment;
      }
    }
    const prior = chain.get(fragment.id);
    if (prior) {
      if (!prior.paths.includes(file.path)) prior.paths.unshift(file.path);
      if (hits && prior.spans) prior.spans.unshift(...hits);
      else delete prior.spans;
    } else {
      const { id, attemptId, ticketId, member, specRev, revision, seq, callId, status } = fragment;
      const known = status !== 'unknown' && status !== 'unauthorized';
      chain.set(id, { side, changeId: id, id, attemptId: known ? attemptId : null, ticketId: known ? ticketId : null,
        member: known ? member : null, specRev: known ? specRev : null, revision, seq, callId,
        paths: unique([file.path, ...(file.before ? [file.before.path] : []), ...(file.after ? [file.after.path] : [])]),
        ...(hits ? { spans: [...hits] } : {}) });
    }
  }
  return [...chain.values()].reverse();
}

/** A native overwrite has no patch result; trace the net incoming file it would replace. */
export function incomingFileContributors(before: TreeEntry, after: TreeEntry, fragments: readonly Fragment[],
  objects: ContributionObjects, spans?: readonly Span[]): MergeContributor[] {
  const edits = supportingChanges(lineage(fragments), { entry: before, id: before.fileId }, { entry: after, id: after.fileId });
  return trace('theirs', edits, spans?.map(span => ({ start: span.outputStart, end: span.outputEnd })), objects);
}

function verifiedPath(index: Lineage, before: TreeEntry, after: TreeEntry,
  prefer?: (fragment: Fragment) => boolean, fileId?: string): boolean {
  if (!before.object || !after.object || before.path !== after.path) return false;
  const edits = index.get(`path:${before.path}`);
  if (!edits) return false;
  const first = edits.findLastIndex(({ file }) => file.before && matchesImage(before, file.before));
  if (first < 0) return false;
  let image = before;
  for (let i = first; i < edits.length; i++) {
    const { file, fragment } = edits[i]!;
    if (!file.before || !file.after?.object || !matchesImage(image, file.before) ||
      fileId && (file.before.fileId !== fileId || file.after.fileId !== fileId || !fragment.attemptId ||
        fragment.status === 'unknown' || fragment.status === 'unauthorized') ||
      (file.before.fileId && file.after.fileId && file.before.fileId !== file.after.fileId) ||
      (prefer && !prefer(fragment))) return false;
    image = file.after;
  }
  return matchesImage(image, after);
}

function recordedSpans(before: TreeEntry, after: TreeEntry, changes: readonly Change[], objects: ContributionObjects,
  start: Buffer, final: Buffer): Span[] | undefined {
  if (!before.object || !after.object || before.path !== after.path) return;
  const first = changes.findLastIndex(({ file }) => file.before && matchesImage(before, file.before));
  if (first < 0 || changes.length - first > 256) return;
  const id = before.fileId ?? after.fileId ?? changes[first]!.file.before!.fileId;
  let previous = before, bytes = start;
  let result: readonly Span[] = [];
  let budget = 16 * 1024 * 1024;
  for (let i = first; i < changes.length; i++) {
    const { file } = changes[i]!;
    if (!file.before || !file.after?.object || !matchesImage(previous, file.before) || file.after.path !== before.path ||
        file.before.fileId !== id || file.after.fileId !== id || file.after.size > textComparisonLimit || (budget -= file.after.size) < 0) return;
    if (!equalBytes(file.before, file.after)) {
      if (!file.spans?.length) return;
      const output = equalBytes(file.after, after) ? final : objects.read(file.after);
      if (!provenSpans(bytes, output, file.spans) || result.length + file.spans.length > 16_384) return;
      result = result.length ? composeSpans(result, file.spans) : file.spans;
      if (!provenSpans(start, output, result)) return;
      bytes = output;
    }
    previous = file.after;
  }
  if (!matchesImage(previous, after)) return;
  return result.filter(span => !start.subarray(span.start, span.end).equals(bytes.subarray(span.outputStart, span.outputEnd)));
}

// Reusing an exact recorded transition does not require opening its objects.
function exactSpans(index: Lineage, before: TreeEntry, after: TreeEntry): Span[] | undefined {
  const tip = (after.fileId && index.get(idKey(after.fileId)) || index.get(`path:${after.path}`))?.at(-1)?.file;
  if (!tip?.spans) return;
  if (matchesImage(before, tip.before) && matchesImage(after, tip.after)) return tip.spans;
  // A proved identity move changes only the location of the byte proof.
  if (before.path === after.path && after.fileId && before.fileId === after.fileId &&
      tip.before?.fileId === after.fileId && tip.after?.fileId === after.fileId && tip.before.path === tip.after.path &&
      equalEntry(before, tip.before) && equalEntry(after, tip.after)) return tip.spans;
}

// Unlike the causal contributor trace, priority follows the bytes still in
// the incoming image. An earlier team save entirely overwritten by a verified
// user save cannot make those replaced bytes count as team input.
function preferredBytes(changes: readonly Change[], base: TreeEntry, span: Span, prefer: (fragment: Fragment) => boolean): boolean {
  let start = span.outputStart, end = span.outputEnd;
  const deletion = start === end;
  for (let i = changes.length - 1; i >= 0; i--) {
    const { fragment, file } = changes[i]!;
    if (!file.spans) return false;
    let shift = 0;
    for (const edit of file.spans) {
      if (deletion && edit.outputStart <= start && edit.outputEnd >= start) {
        if (edit.outputStart < start && start < edit.outputEnd) return false;
        if (edit.outputStart === edit.outputEnd && !edit.ambiguous && prefer(fragment)) {
          // An empty output is not enough: prove the same original deletion
          // range through the earlier, disjoint transitions.
          let lo = edit.start, hi = edit.end;
          for (let j = i; j-- > 0 && !matchesImage(base, changes[j + 1]!.file.before);) {
            const prior = changes[j]!.file.spans;
            if (!prior) return false;
            let offset = 0;
            for (const earlier of prior) {
              if (earlier.outputEnd <= lo) offset = earlier.end - earlier.outputEnd;
              else if (earlier.outputStart >= hi) break;
              else return false;
            }
            lo += offset;
            hi += offset;
          }
          return lo <= span.start && hi >= span.end;
        }
        if (edit.outputStart === edit.outputEnd) return false;
      }
      if (edit.outputEnd <= start) shift = edit.end - edit.outputEnd;
      else if (edit.outputStart >= end) break;
      else return edit.outputStart <= start && edit.outputEnd >= end && prefer(fragment);
    }
    if (file.before && matchesImage(base, file.before)) break;
    start += shift;
    end += shift;
  }
  return false;
}

export function mergeTrees(base: Tree, ours: Tree, theirs: Tree, objects: ContributionObjects, options: MergeOptions = {}): MergeResult {
  return compareScopes(base, ours, theirs, objects, options);
}

/** Merge immutable images; no attribution or tool history participates in a branch decision. */
export function mergeBranchTrees(base: Tree, ours: Tree, theirs: Tree, objects: ContributionObjects,
  options: BranchMergeOptions = {}): MergeResult {
  return compareScopes(base, ours, theirs, objects, { mappingPaths: options.mappingPaths }, undefined, options);
}

function compareScopes(base: Tree, ours: Tree, theirs: Tree, objects: ContributionObjects, options: MergeOptions,
  displacement?: Displacement, branch?: BranchMergeOptions): MergeResult {
  const deltas = [...treeDeltas(base, ours), ...treeDeltas(base, theirs)];
  const inPlace = deltas.length > 0 && deltas.every(file => file.before?.fileId &&
    file.before.fileId === file.after?.fileId && file.before.object && file.after.object);
  if (inPlace) {
    const paths = new Set<string>();
    for (const file of deltas) for (let path = file.path; path && !paths.has(path); path = dir(path)) paths.add(path);
    const scoped = (tree: Tree): Tree => {
      const selected: Tree = new Map();
      for (const path of paths) {
        const entry = tree.get(path);
        if (entry) selected.set(path, entry);
      }
      inheritBaselineIdentities(selected, tree);
      return selected;
    };
    const plan = compareTrees(scoped(base), scoped(ours), scoped(theirs), objects, options, displacement, undefined, undefined, branch);
    if (plan.files.length) {
      // An in-place comparison proves only writes inside the selected scope.
      const tree = new Map(theirs);
      inheritBaselineIdentitiesFrom(tree, [theirs, base, ours], options.mappingPaths);
      for (const file of plan.files) {
        options.mappingPaths?.add(file.path);
        if (file.after) tree.set(file.path, file.after); else tree.delete(file.path);
      }
      plan.tree = tree;
    } else plan.tree = theirs;
    return plan;
  }
  return compareTrees(base, ours, theirs, objects, options, displacement, undefined, options.mappingPaths, branch);
}

/** Replace a reported envelope in both the base and historical main, then merge all remaining edits normally. */
function resolvedBytes(base: Buffer, ours: Buffer, theirs: Buffer, ranges: readonly Interval[]) {
  const own = diffSpans(base, ours), incoming = diffSpans(base, theirs);
  if (!Array.isArray(own) || !Array.isArray(incoming)) return;
  const locate = (spans: Span[], { start, end }: Interval) => {
    let offset = 0, endOffset = 0;
    for (const span of spans) {
      if (span.start < start && span.end > start || span.start < end && span.end > end) return;
      const delta = inserted(span) - width(span);
      if (span.end < start || span.end === start && span.start < start) offset += delta;
      if (span.end <= end) endOffset += delta;
    }
    return { start: start + offset, end: end + endOffset };
  };
  const baseParts: Buffer[] = [], targetParts: Buffer[] = [];
  let from = 0, remote = 0;
  for (const range of ranges) {
    const local = locate(own, range), target = locate(incoming, range);
    if (!local || !target) return;
    const replacement = ours.subarray(local.start, local.end);
    baseParts.push(base.subarray(from, range.start), replacement);
    targetParts.push(theirs.subarray(remote, target.start), replacement);
    from = range.end;
    remote = target.end;
  }
  baseParts.push(base.subarray(from));
  targetParts.push(theirs.subarray(remote));
  const merged = mergeContent(Buffer.concat(baseParts), ours, Buffer.concat(targetParts));
  if (!merged.conflicts) return merged.bytes;
}

function compareTrees(base: Tree, ours: Tree, theirs: Tree, objects: ContributionObjects, options: MergeOptions,
  displacement?: Displacement, attachedPaths?: ReadonlySet<string>, mappingPaths?: Set<string>, branch?: BranchMergeOptions): MergeResult {
  const conflicts: MergeConflict[] = [];
  const failed = (): MergeResult => ({ tree: theirs, files: [], conflicts, provenance: [] });
  const history = branch ? undefined : { ours: lineage(options.ours ?? []), theirs: lineage(options.theirs ?? []) };
  const namespaceKey = namespaceKeys([base, ours, theirs]);
  const predicate = typeof options.preferTheirs === 'function' ? options.preferTheirs : undefined;
  const authors = (side: Side, base: Node | undefined, node: Node | undefined, spans?: Span[]) =>
    history ? trace(side, supportingChanges(history[side], base, node),
      spans?.map(span => ({ start: span.outputStart, end: span.outputEnd })), objects) : [];
  function preferred(base: Node | undefined, node: Node | undefined) {
    if (options.preferTheirs === true) return true;
    if (!predicate || !history) return false;
    const edits = supportingChanges(history.theirs, base, node, true);
    return edits.length > 0 && edits.every(({ fragment }) => predicate(fragment));
  }
  function supersede(base: Node | undefined, node: Node | undefined, spans?: Span[]) {
    if (!displacement) return;
    for (const author of authors('ours', base, node, spans)) displacement.authors.add(author.id);
  }
  const conflict = (kind: MergeConflict['kind'], reason: string, { base: b, ours: o, theirs: t }: Triple,
    extra: string[] = [], coordinates?: MergeConflict['coordinates'], namespace: Triple[] = []) => {
    const path = t?.entry.path ?? o?.entry.path ?? b?.entry.path ?? extra[0]!;
    const paths = unique([b?.entry.path, o?.entry.path, t?.entry.path, ...extra,
      ...namespace.flatMap(({ base, ours, theirs }) => [base?.entry.path, ours?.entry.path, theirs?.entry.path])]
      .filter((p): p is string => !!p));
    const contributors = new Map<string, MergeContributor>();
    for (const side of ['ours', 'theirs'] as const) {
      const tip = side === 'ours' ? o : t;
      const rows = namespace.some(slots => slots[side] === tip)
        ? [] : authors(side, b, tip, coordinates?.flatMap(pair => pair[side] ?? []));
      for (const ancestor of namespace) rows.push(...authors(side, ancestor.base, ancestor[side]));
      for (const row of rows) {
        const key = `${side}:${row.id}`;
        const previous = contributors.get(key);
        if (previous) previous.paths = unique([...previous.paths, ...row.paths]);
        else contributors.set(key, row);
      }
    }
    conflicts.push({ kind, reason, path, paths, fileId: b?.id ?? o?.id ?? t?.id,
      base: b?.entry ?? null, ours: o?.entry ?? null, theirs: t?.entry ?? null,
      ...(coordinates ? { coordinates, spans: coordinates.flatMap(pair => [...(pair.ours ? [pair.ours] : []),
        ...(pair.theirs ? [pair.theirs] : [])]) } : {}),
      contributors: [...contributors.values()],
    });
  };

  // The installed shared input can lack native IDs. A checkpoint binding or
  // a connected authored preimage chain can supply one; a digest alone cannot.
  const bindings = new Map<string, string>();
  const origin = [baselineIdentities(base), baselineIdentities(ours), baselineIdentities(theirs)];
  for (const [path, from] of base) {
    const a = ours.get(path), b = theirs.get(path);
    const ids = from.fileId ? [from.fileId] : [from.baseFileId, a?.baseFileId, b?.baseFileId, ...origin.map(ids => ids?.get(path))]
      .filter((id): id is string => !!id);
    if (new Set(ids).size > 1) conflict('identity', 'Checkpoint baseline identity bindings disagree.', {}, [path]);
    const id = ids[0] ?? (history && a?.fileId && verifiedPath(history.ours, from, a, undefined, a.fileId) ? a.fileId : undefined);
    if (id) bindings.set(path, id);
  }
  function index(tree: Tree, side: 'base' | Side) {
    const nodes = new Map<string, Node>(), paths = new Map<string, string>();
    for (const [path, entry] of tree) {
      const from = base.get(path);
      const bound = bindings.get(path);
      const id = entry.fileId ?? (from && (tree === base || equalEntry(entry, from) || bound &&
        (entry.baseFileId === bound || branch?.physicalPaths && side === 'theirs' &&
          (from.mode === directoryMode) === (entry.mode === directoryMode) ||
          history && side === 'theirs' && options.preferTheirs && verifiedPath(history.theirs, from, entry, predicate)))
        ? bound : undefined);
      const key = id ? idKey(id) : `path:${path}`;
      const node: Node = { entry, id, name: path.slice(path.lastIndexOf('/') + 1), parent: '' };
      if (nodes.has(key)) conflict('identity', 'File identity is bound to more than one path.', { [side]: node }, [nodes.get(key)!.entry.path]);
      if (entry.path !== path) conflict('structure', 'Entry does not match its canonical path.', { [side]: node }, [path]);
      const nameKey = namespaceKey(path);
      const existing = paths.get(nameKey);
      if (existing !== undefined) conflict('occupied', 'Two entries claim the same namespace name.', { [side]: node }, [nodes.get(existing)!.entry.path]);
      nodes.set(key, node);
      paths.set(nameKey, key);
    }
    for (const node of nodes.values()) {
      const parent = dir(node.entry.path);
      if (!parent) continue;
      const key = paths.get(namespaceKey(parent));
      if (!key || tree.get(parent)?.mode !== directoryMode) {
        conflict('structure', 'Entry has no verified directory parent.', { [side]: node }, [parent]);
      } else node.parent = key;
    }
    return { nodes, paths };
  }
  const { nodes: A, paths: basePaths } = index(base, 'base');
  const { nodes: B, paths: localPaths } = index(ours, 'ours');
  const { nodes: C, paths: targetPaths } = index(theirs, 'theirs');
  if (conflicts.length) return failed();

  // Only independently created virtual directories can share a namespace slot.
  // Rekey before comparing children so nested joins do not depend on tree order.
  let joined: Map<string, string> | undefined;
  if (branch && !branch.physicalPaths) for (const [path, local] of ours) {
    if (local.mode !== directoryMode || !local.fileId || local.baseFileId) continue;
    const target = theirs.get(path);
    if (!target?.fileId || target.baseFileId || !equalEntry(local, target) || local.fileId === target.fileId) continue;
    const from = idKey(local.fileId), to = idKey(target.fileId), name = namespaceKey(path);
    if (basePaths.has(name) || origin.some(ids => ids?.has(path)) || A.has(from) || A.has(to) || C.has(from) || B.has(to)) continue;
    const node = B.get(from)!;
    B.delete(from);
    B.set(to, node);
    localPaths.set(name, to);
    (joined ??= new Map()).set(local.fileId, target.fileId);
  }
  if (joined) for (const node of B.values()) {
    if (node.parent) node.parent = localPaths.get(namespaceKey(dir(node.entry.path)))!;
  }
  const chosen = new Map<string, Node>();
  const mergedSpans = new Map<string, Span[]>();
  const oursOnly = new Map<string, Span[]>();
  const triple = (key: string): Triple => ({ base: A.get(key), ours: B.get(key), theirs: C.get(key) });
  const keys = new Set(A.keys());
  for (const key of B.keys()) keys.add(key);
  for (const key of C.keys()) keys.add(key);
  for (const key of keys) {
    const slots = triple(key);
    const { base: b, ours: o, theirs: t } = slots;
    const favorTarget = () => {
      if (!preferred(b, t)) return false;
      supersede(b, o);
      if (t) chosen.set(key, t);
      return true;
    };
    if (!b) {
      if (o && t && (!o.id || !unchanged(o, t))) {
        if (!favorTarget()) conflict('occupied', 'Independent or different creations claim the same identity or name.', slots);
      } else chosen.set(key, (t ?? o)!);
      continue;
    }
    if (!o || !t) {
      const retained = o ?? t;
      if (retained && !unchanged(b, retained)) {
        const replacement = (o ? targetPaths : localPaths).get(namespaceKey(b.entry.path));
        if (replacement) {
          const occupant = triple(replacement);
          const typeChanged = ((o ? occupant.theirs : occupant.ours)?.entry.mode === directoryMode) !== (b.entry.mode === directoryMode);
          conflict(typeChanged ? 'structure' : 'identity', 'One side replaced the namespace entry the other side changed.',
            { base: b, ours: o ?? occupant.ours, theirs: t ?? occupant.theirs }, [], undefined, [slots, occupant]);
        } else if (!b.id || !favorTarget()) {
          conflict('delete-modify', 'One side deleted a file the other side changed.', slots);
        }
      }
      continue;
    }
    if ([o, t].some(node => (node.entry.mode === directoryMode) !== (b.entry.mode === directoryMode))) {
      conflict('structure', 'A file and a directory cannot share the same identity.', slots);
      continue;
    }
    if (unchanged(b, o)) { chosen.set(key, t); continue; }
    if (unchanged(b, t)) { chosen.set(key, o); continue; }
    if (!b.id) {
      // A real snapshot has no provider ID. Exact-path before/after chains
      // may prove regular-file edits without inferring moves or recreation.
      const path = b.entry.path;
      if (!branch?.physicalPaths && (!history || !options.preferTheirs || t.entry.path !== path ||
          !verifiedPath(history.ours, b.entry, o.entry) ||
          !(attachedPaths?.has(path) || verifiedPath(history.theirs, b.entry, t.entry, predicate)))) {
        conflict('identity', 'Both sides changed a path without proof of common file identity.', slots);
        continue;
      }
      displacement?.attachedPaths.add(path);
    }
    if (unchanged(o, t)) { chosen.set(key, t); continue; }
    const oursMoved = !equalLocation(b, o), theirsMoved = !equalLocation(b, t);
    if (oursMoved && theirsMoved && !equalLocation(o, t)) {
      if (!equalEntry(b.entry, o.entry) || !favorTarget()) conflict('move', 'The same file was moved to different destinations.', slots);
      continue;
    }
    if ([o, t].some(node => node.entry.path === b.entry.path && node.parent !== b.parent)) {
      conflict('identity', 'The file remained at the same path but its directory identity changed.', slots, [], undefined,
        unique([b.parent, o.parent, t.parent]).filter(Boolean).map(triple));
      continue;
    }
    const location = oursMoved && !theirsMoved ? o : t;
    const mode = o.entry.mode !== b.entry.mode ? o.entry.mode : t.entry.mode;
    let data = t.entry;
    if (equalBytes(b.entry, t.entry)) data = o.entry;
    else if (!equalBytes(o.entry, t.entry) && !equalBytes(b.entry, o.entry)) {
      if (Math.max(b.entry.size, o.entry.size, t.entry.size) > textComparisonLimit) {
        conflict('budget', 'Text comparison exceeds its proof budget.', slots);
        continue;
      }
      const preimage = objects.read(b.entry), local = objects.read(o.entry), remote = objects.read(t.entry);
      const edits = history?.theirs.get(key) ?? history?.theirs.get(`path:${t.entry.path}`);
      const incoming = edits && recordedSpans(b.entry, t.entry, edits, objects, preimage, remote);
      const ownEdits = history?.ours.get(key) ?? history?.ours.get(`path:${o.entry.path}`);
      let preferTheirs: true | ((span: Span) => boolean) | undefined;
      if (options.preferTheirs === true || predicate && history && verifiedPath(history.theirs, b.entry, t.entry, predicate)) preferTheirs = true;
      else if (predicate && edits && incoming) preferTheirs = span => preferredBytes(edits, b.entry, span, predicate);
      const result = mergeContent(preimage, local, remote, {
        ours: options.oursSpans?.get(o.entry.path) ?? (ownEdits && recordedSpans(b.entry, o.entry, ownEdits, objects, preimage, local)),
        theirs: incoming, preferTheirs,
      });
      if (result.conflicts) {
        const ranges = branch?.resolveRanges?.(o.entry.path);
        const resolved = ranges?.length ? resolvedBytes(preimage, local, remote, ranges) : undefined;
        if (resolved) {
          const spans = diffSpans(remote, resolved);
          if (Array.isArray(spans)) mergedSpans.set(key, spans);
          chosen.set(key, { ...location, entry: { ...t.entry,
            object: remote.equals(resolved) ? t.entry.object : objects.write(resolved), size: resolved.length, mode } });
          continue;
        }
      }
      if (result.conflicts) {
        const kind = result.conflicts[0]!.reason;
        const coordinates = result.conflicts.flatMap(({ reason, ours, theirs }) => {
          if (!ours || !theirs) return [];
          const start = Math.max(ours.start, theirs.start), end = Math.min(ours.end, theirs.end);
          if (reason === 'overlap' && start < end) {
            const left = clipSpan(preimage, local, ours, start, end), right = clipSpan(preimage, remote, theirs, start, end);
            if (left && right) return [{ ours: left, theirs: right }];
          }
          return [{ ours, theirs }];
        });
        conflict(kind, kind === 'overlap' ? 'The changes overlap in the common preimage.' : `No proven text alignment (${kind}).`,
          slots, [], coordinates.length ? coordinates : undefined);
        continue;
      }
      const object = result.spans.length ? objects.write(result.bytes) : t.entry.object;
      data = { ...t.entry, object, size: result.bytes.length };
      mergedSpans.set(key, result.spans);
      oursOnly.set(key, result.oursOnly);
      if (result.superseded.length) supersede(b, o, result.superseded);
      if (displacement && o.entry.path === t.entry.path && b.entry.path === o.entry.path &&
          (result.superseded.length || result.equivalent.length)) {
        displacement.masks.set(o.entry.path, [...result.equivalent, ...result.superseded].sort((a, b) => a.start - b.start));
      }
    }
    chosen.set(key, { ...location, entry: { ...data, mode } });
  }

  // Namespace checks are still necessary when another path has a byte
  // conflict: partial sync needs to retain both sets of disputed paths.
  const result: Tree = new Map();
  const finalPaths = new Map<string, string>();
  const occupants = new Map<string, string>();
  const resolving = new Set<string>();
  const discarded = new Set<string>();
  function install(key: string): string | undefined {
    const settled = finalPaths.get(key);
    if (settled) return settled;
    const node = chosen.get(key);
    if (!node) return;
    if (resolving.has(key)) {
      conflict('move', 'Combined moves create a directory cycle.', triple(key));
      return;
    }
    resolving.add(key);
    let parent = node.parent ? chosen.get(node.parent) : undefined;
    if (node.parent && !parent) {
      const liveParent = C.get(node.parent);
      const liveChild = C.get(key), baseChild = A.get(key);
      if (liveParent && liveChild && (!baseChild || !unchanged(baseChild, liveChild)) && preferred(baseChild, liveChild)) {
        parent = liveParent;
        for (let key = node.parent; key && !chosen.has(key);) {
          const ancestor = C.get(key)!;
          chosen.set(key, ancestor);
          supersede(A.get(key), B.get(key));
          key = ancestor.parent;
        }
      }
    }
    const parentPath = parent && parent.entry.mode === directoryMode ? install(node.parent) : undefined;
    resolving.delete(key);
    if (node.parent && !parentPath) {
      const parentBase = A.get(node.parent);
      const replacement = parentBase && targetPaths.get(namespaceKey(parentBase.entry.path));
      if (discarded.has(node.parent) || parentBase?.id && !replacement && !C.has(node.parent) && preferred(parentBase, undefined)) {
        supersede(A.get(key), B.get(key));
        chosen.delete(key);
        discarded.add(key);
      } else {
        const occupant = replacement ?? targetPaths.get(namespaceKey(dir(node.entry.path)));
        conflict('structure', 'The chosen directory identity does not survive in the result.', triple(key), [], undefined,
          unique([node.parent, ...(occupant ? [occupant] : [])]).map(triple));
      }
      return;
    }
    const path = parentPath ? `${parentPath}/${node.name}` : node.name;
    checkPath(path);
    if (isControl(path)) throw new Error(`Control path in merge: ${path}`);
    const name = namespaceKey(path);
    const claim = options.preferTheirs && targetPaths.get(name);
    if (claim && claim !== key && chosen.has(claim)) {
      const t = C.get(claim)!, b = A.get(claim);
      const original = C.get(key), localBase = A.get(key), local = B.get(key);
      if ((node.entry.mode === directoryMode) === (t.entry.mode === directoryMode) &&
          (!localBase || !local || equalEntry(localBase.entry, local.entry)) &&
          (!b || !unchanged(b, t)) && preferred(b, t)) {
        supersede(localBase, local);
        if (original) {
          if (original === node) {
            conflict('occupied', 'The incoming object cannot be restored at an unoccupied location.', triple(key), [path]);
            return;
          }
          chosen.set(key, original);
          return install(key);
        }
        chosen.delete(key);
        discarded.add(key);
        return;
      }
    }
    const previous = occupants.get(name);
    if (previous !== undefined) {
      const claims = [triple(previous), triple(key)];
      const claimant = (side: Side) => claims.find(slot => slot[side] && namespaceKey(slot[side]!.entry.path) === name) ??
        claims.find(slot => slot[side] && (!slot.base || !unchanged(slot.base, slot[side]!)));
      const local = claimant('ours'), remote = claimant('theirs');
      conflict('occupied', 'The destination is occupied by a different file identity.',
        { base: local?.base ?? remote?.base, ours: local?.ours, theirs: remote?.theirs }, [path], undefined, claims);
      return;
    }
    occupants.set(name, key);
    finalPaths.set(key, path);
    const entry = node.entry;
    // baseFileId names the V0 occupant at an exact path, not the moved file.
    const baseFileId = path === entry.path ? entry.baseFileId :
      origin[0]?.get(path) ?? origin[1]?.get(path) ?? origin[2]?.get(path) ??
      (base.get(path)?.fileId === undefined ? bindings.get(path) : undefined);
    result.set(path, path === entry.path && (!node.id || entry.fileId)
      ? entry : { ...entry, path, fileId: node.id, baseFileId });
    return path;
  }
  for (const key of chosen.keys()) install(key);
  if (conflicts.length) return failed();
  inheritBaselineIdentitiesFrom(result, [theirs, base, ours], mappingPaths);
  const files = treeDeltas(theirs, result, undefined, mappingPaths);
  const writes = new Map(files.map(file => [file.path, file]));
  for (const prior of C.values()) {
    const delta = writes.get(prior.entry.path);
    if (delta?.before && !delta.before.fileId && prior.id) delta.before = { ...delta.before, fileId: prior.id };
  }
  const provenance: MergeProvenance[] = [];
  const byId = new Map((options.ours ?? []).map(fragment => [fragment.id, fragment]));
  for (const key of keys) {
    const { base: b, ours: o, theirs: t } = triple(key);
    const from = t?.entry.path;
    const to = finalPaths.get(key);
    const paths = unique([from, to].filter((path): path is string => !!path && writes.has(path)));
    if (!paths.length) continue;
    if (branch) {
      if (from && from === to && mergedSpans.has(key)) writes.get(from)!.spans = mergedSpans.get(key);
      continue;
    }
    const original = unique([b?.entry.path, o?.entry.path].filter((path): path is string => !!path));
    const path = to ?? from!;
    const own = authors('ours', b, o, oursOnly.get(key));
    const incoming = authors('theirs', b, t);
    const row: MergeProvenance = { fileId: o?.id ?? b?.id ?? t?.id, path, fromPath: b?.entry.path ?? o?.entry.path ?? from!, toPath: path,
      paths: unique([...original, ...paths]), oursPaths: original, theirsPaths: from ? [from] : [],
      writes: paths.map(path => {
        const parent = dir(path);
        const establishedParentId = base.get(parent)?.fileId ?? bindings.get(parent);
        return { path, establishedParentId, beforeParentId: theirs.get(parent)?.fileId ?? establishedParentId,
          afterParentId: result.get(parent)?.fileId ?? establishedParentId };
      }), contributors: [...own, ...incoming] };
    provenance.push(row);
    if (options.authorize) {
      if (!own.length) conflict('authority', `No author has a proved contribution to the write at ${path}.`, triple(key), row.paths);
      for (const author of own) if (byId.get(author.id)?.status === 'unauthorized' || !options.authorize(byId.get(author.id)!, row)) {
        conflict('authority', `Change ${author.id} cannot write the relocated path ${path}.`, triple(key), row.paths);
      }
    }
    if (from && from === to && mergedSpans.has(key)) writes.get(from)!.spans = mergedSpans.get(key);
  }
  if (conflicts.length) return failed();
  if (history) for (const file of files) if (!file.spans && file.before && file.after) {
    const spans = exactSpans(history.ours, file.before, file.after);
    if (spans) file.spans = spans;
  }
  if (joined && branch?.joinedDirectories) for (const [from, to] of joined) branch.joinedDirectories.set(from, to);
  return { tree: files.length ? result : theirs, conflicts, files, provenance };
}

export type DraftRebase = MergeResult & {
  fragments: Fragment[];
  equivalent: string[];
  superseded: string[];
};

type Mask = Interval & { base: Buffer };

function projectedBytes(bytes: Buffer, masks: readonly Mask[]): Buffer {
  const parts: Buffer[] = [];
  let seek = 0;
  for (const mask of masks) {
    parts.push(bytes.subarray(seek, mask.start), mask.base);
    seek = mask.end;
  }
  parts.push(bytes.subarray(seek));
  return Buffer.concat(parts);
}

function maskedCoordinate(point: number, masks: readonly Mask[], after: boolean) {
  let offset = point;
  for (const mask of masks) {
    if (mask.end > point || mask.start === point && !after) break;
    offset += mask.base.length - (mask.end - mask.start);
  }
  return offset;
}

// Restore absorbed regions to their common input in every original preimage
// and postimage, not just the net result. This keeps later saves from acquiring
// effects that belonged to an earlier author.
function projectDrafts(start: TreeEntry, net: readonly Span[], files: readonly FileDelta[],
  objects: ContributionObjects): Map<FileDelta, FileDelta | null> | undefined {
  if (!start.object || start.size > textComparisonLimit || files.some(file => !file.spans?.length || !file.before || !file.after ||
      Math.max(file.before.size, file.after.size) > textComparisonLimit ||
      file.before.fileId !== start.fileId || file.after.fileId !== start.fileId ||
      file.before.mode !== start.mode || file.after.mode !== start.mode)) return;
  const base = objects.read(start);
  let masks: Mask[] = net.map(span => ({ start: span.start, end: span.end, base: base.subarray(span.start, span.end) }));
  const filtered = new Map<FileDelta, FileDelta | null>();
  for (const file of files) {
    const before = objects.read(file.before!), after = objects.read(file.after!);
    const refined = refineSpans(before, after, file.spans!);
    if (!refined) return;
    const next = masks.map(mask => ({ ...mask }));
    const kept: Span[] = [];
    for (const span of refined) {
      const cuts = [span.start];
      for (const mask of masks) {
        if (mask.end <= span.start) continue;
        if (mask.start >= span.end) break;
        if (mask.start > cuts.at(-1)!) cuts.push(mask.start);
        if (mask.end < span.end && mask.end > cuts.at(-1)!) cuts.push(mask.end);
      }
      cuts.push(span.end);
      for (let j = 0; j + 1 < cuts.length; j++) {
        const piece = clipSpan(before, after, span, cuts[j]!, cuts[j + 1]!);
        if (!piece) return;
        let absorbed = false;
        const delta = inserted(piece) - width(piece), point = !width(piece);
        for (const [i, mask] of masks.entries()) {
          const shifted = next[i]!;
          if (piece.end < mask.start || piece.end === mask.start && !point) {
            shifted.start += delta;
            shifted.end += delta;
          } else if (piece.start > mask.end || piece.start === mask.end && !point) {
            continue;
          } else if (mask.start <= piece.start && piece.end <= mask.end) {
            if (absorbed || point && mask.start !== mask.end && (piece.start === mask.start || piece.start === mask.end)) return;
            absorbed = true;
            shifted.end += delta;
          } else return;
        }
        if (!absorbed) kept.push(piece);
      }
    }
    if (!kept.length) filtered.set(file, null);
    else {
      const preimage = projectedBytes(before, masks), postimage = projectedBytes(after, next);
      const spans = kept.map(span => ({ ...span,
        start: maskedCoordinate(span.start, masks, true), end: maskedCoordinate(span.end, masks, !width(span)),
        outputStart: maskedCoordinate(span.outputStart, next, true), outputEnd: maskedCoordinate(span.outputEnd, next, !inserted(span)) }));
      if (!provenSpans(preimage, postimage, spans)) return;
      filtered.set(file, { path: file.path, before: { ...file.before!, object: objects.write(preimage), size: preimage.length },
        after: { ...file.after!, object: objects.write(postimage), size: postimage.length }, spans });
    }
    masks = next;
  }
  if (masks.some((mask, i) => mask.start !== net[i]!.outputStart || mask.end !== net[i]!.outputEnd)) return;
  return filtered;
}

function matchesPreimage(entry: TreeEntry | undefined, before: TreeEntry | null) {
  if (!entry || !before) return !entry && !before;
  return equalEntry(entry, before) && (!entry.fileId || !before.fileId || entry.fileId === before.fileId);
}

function proofFailure(fragment: Fragment | undefined, file: FileDelta | undefined, reason: string): MergeConflict {
  const path = file?.path ?? fragment?.files[0]?.path ?? '';
  const contributors = fragment ? trace('ours', lineage([fragment]).get(`path:${path}`) ?? []) : [];
  return { kind: 'replay', reason, path, paths: path ? [path] : [], fileId: file?.after?.fileId ?? file?.before?.fileId,
    base: file?.before ?? null, ours: file?.after ?? null, theirs: null, contributors };
}

export function rebaseDrafts(base: Tree, work: Tree, target: Tree, fragments: readonly Fragment[],
  objects: ContributionObjects, options: MergeOptions = {}): DraftRebase {
  const displacement: Displacement = { masks: new Map(), authors: new Set(), attachedPaths: new Set() };
  const overall = compareScopes(base, work, target, objects, { ...options, ours: fragments, authorize: undefined }, displacement);
  const failed = (conflicts: MergeConflict[]): DraftRebase => ({
    tree: work, fragments: [...fragments], equivalent: [], superseded: [], conflicts, files: [], provenance: [],
  });
  if (overall.conflicts.length) return failed(overall.conflicts);

  // Validate the full, unchanged source ledger before deciding what can disappear.
  const original = new Map(base);
  const byPath = new Map<string, FileDelta[]>();
  const parents = new Map<string, string>();
  const identities = new Map<string, string>();
  const ids = new Set<string>();
  function root(path: string): string {
    let parent = parents.get(path);
    while (parent && parent !== path) {
      const next = parents.get(parent);
      if (!next) break;
      parents.set(path, next);
      path = parent;
      parent = next;
    }
    return path;
  }
  for (const fragment of fragments) {
    if (ids.has(fragment.id)) return failed([proofFailure(fragment, undefined, `Duplicate fragment ${fragment.id}.`)]);
    ids.add(fragment.id);
    for (const file of fragment.files) {
      if (!matchesPreimage(original.get(file.path), file.before)) {
        return failed([proofFailure(fragment, file, `Fragment ${fragment.id} has no matching original preimage.`)]);
      }
      for (const entry of [file.before, file.after]) if (entry?.fileId) {
        const seen = identities.get(entry.fileId);
        if (seen) {
          const a = root(file.path), b = root(seen);
          if (a !== b) parents.set(a, b);
        } else identities.set(entry.fileId, file.path);
      }
      const existing = byPath.get(file.path);
      if (existing) existing.push(file);
      else byPath.set(file.path, [file]);
    }
    for (const file of fragment.files) {
      if (file.after) original.set(file.path, file.after);
      else original.delete(file.path);
    }
  }
  const missing = treeDeltas(original, work)[0];
  if (missing) return failed([proofFailure(undefined, missing, 'The original fragments do not reconstruct the full working tree.')]);

  for (const path of byPath.keys()) for (let ancestor = dir(path); ancestor; ancestor = dir(ancestor)) {
    if (!byPath.has(ancestor)) continue;
    const a = root(path), b = root(ancestor);
    if (a !== b) parents.set(a, b);
  }
  const pending = new Set<string>();
  const written = new Set(overall.files.map(file => file.path));
  for (const file of overall.files) {
    for (const entry of [file.before, file.after]) if (entry?.fileId) {
      const originalPath = identities.get(entry.fileId);
      if (originalPath) pending.add(root(originalPath));
    }
    for (let path = file.path; path; path = dir(path)) if (byPath.has(path)) pending.add(root(path));
  }
  const blockedWhole = new Set<string>();
  for (const path of byPath.keys()) for (let p = dir(path); p; p = dir(p)) {
    // A changed ancestor in E can invalidate descendant ancestry even if the
    // destination's bytes happen to match.
    if (written.has(p)) blockedWhole.add(root(path));
  }
  const filtered = new Map<FileDelta, FileDelta | null>();
  for (const [path, files] of byPath) {
    if (!pending.has(root(path)) && !blockedWhole.has(root(path))) {
      for (const file of files) filtered.set(file, null);
      continue;
    }
    const start = base.get(path), masks = displacement.masks.get(path);
    if (!start || !masks) continue;
    // V0 has no native IDs until the first verified preimage binds the path.
    const partial = projectDrafts(start.fileId ? start : { ...start, fileId: files[0]?.before?.fileId }, masks, files, objects);
    if (partial) for (const [file, delta] of partial) filtered.set(file, delta);
  }

  const projected = new Map(base);
  inheritBaselineIdentities(projected, base, work);
  let rebased = target;
  const next: Fragment[] = [], equivalent: string[] = [];
  const retired = new Set<string>();
  for (const fragment of fragments) {
    const files = fragment.files.flatMap(file => filtered.has(file) ? filtered.get(file) ?? [] : file);
    if (!files.length) { equivalent.push(fragment.id); retired.add(fragment.id); continue; }
    // Ordinary in-place edits need only the modified paths and their ancestors.
    // Namespace changes use the full tree to check both endpoints and subtrees.
    const inPlace = files.every(file => {
      const live = rebased.get(file.path);
      return file.before?.fileId && file.after?.fileId === file.before.fileId && file.before.object && file.after.object &&
        live && (!live.fileId || live.fileId === file.before.fileId);
    });
    const before: Tree = inPlace ? new Map() : new Map(projected);
    inheritBaselineIdentities(before, projected);
    const after: Tree = inPlace ? new Map() : projected;
    const incoming: Tree = inPlace ? new Map() : rebased;
    if (inPlace) for (const file of files) {
      incoming.set(file.path, rebased.get(file.path)!);
      for (let p = dir(file.path); p && !before.has(p); p = dir(p)) {
        const local = projected.get(p), remote = rebased.get(p);
        if (local) { before.set(p, local); after.set(p, local); }
        if (remote) incoming.set(p, remote);
      }
    }
    for (const file of files) {
      if (!matchesPreimage(projected.get(file.path), file.before)) {
        return failed([proofFailure(fragment, file, `Fragment ${fragment.id} lost its preimage during equivalence projection.`)]);
      }
      if (file.before) before.set(file.path, file.before);
      if (file.after) { projected.set(file.path, file.after); if (inPlace) after.set(file.path, file.after); }
      else projected.delete(file.path);
    }
    const change = { ...fragment, files };
    const step = compareTrees(before, after, incoming, objects, { ...options, ours: [change] }, undefined, displacement.attachedPaths);
    if (step.conflicts.length) return failed(step.conflicts.map(conflict => ({
      ...conflict,
      reason: `Draft ${fragment.id} cannot replay on the selected input. ${conflict.reason}`,
      base: conflict.base ? base.get(conflict.base.path) ?? null : null,
      ours: conflict.ours ? work.get(conflict.ours.path) ?? null : null,
      theirs: conflict.theirs ? target.get(conflict.theirs.path) ?? null : null,
      coordinates: undefined, spans: undefined,
    })));
    if (!step.files.length) { equivalent.push(fragment.id); retired.add(fragment.id); continue; }
    if (inPlace) {
      if (rebased === target) {
        rebased = new Map(target);
        inheritBaselineIdentities(rebased, target, overall.tree);
      }
      for (const file of step.files) {
        if (file.after) rebased.set(file.path, file.after);
        else rebased.delete(file.path);
      }
    } else rebased = step.tree;
    const relocated = { ...fragment, files: step.files };
    relocated.prerequisites = unique([...fragment.prerequisites.filter(id => !retired.has(id)), ...fragmentPrerequisites(next, relocated)]);
    next.push(relocated);
  }
  const difference = treeDeltas(rebased, overall.tree)[0];
  if (difference) return failed([proofFailure(undefined, difference, 'Relocated authors do not reconstruct the complete three-way result.')]);
  return { ...overall, tree: rebased, fragments: next, equivalent, superseded: [...displacement.authors] };
}
