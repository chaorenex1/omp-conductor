import { directoryMode } from '../baseline/baseline-files.ts';
import { checkPath, isControl } from '../baseline/baseline-git.ts';
import { baselineIdentities, composeSpans, describeDelta, fragmentPrerequisites, inheritBaselineIdentities, mergeContent, provenSpans, treeDeltas, treeHash,
  width, inserted, type ContributionObjects, type FileDelta, type Fragment, type Span, type Tree,
  type TreeEntry } from './contribution-replay.ts';

export type MergeContributor = Pick<Fragment, 'id' | 'attemptId' | 'ticketId' | 'member' | 'specRev' | 'revision' | 'seq' | 'callId'> & {
  side: 'ours' | 'theirs'; changeId: string; paths: string[]; spans?: Span[];
};
export type MergeConflict = {
  kind: 'identity' | 'delete-modify' | 'move' | 'occupied' | 'structure' | 'overlap' | 'binary' | 'ambiguous' | 'budget' | 'authority' | 'replay';
  reason: string; path: string; paths: string[]; fileId?: string; spans?: Span[];
  coordinates?: { ours?: Span; theirs?: Span }[];
  base: TreeEntry | null; ours: TreeEntry | null; theirs: TreeEntry | null; contributors: MergeContributor[];
};
export type MergeProvenance = {
  fileId?: string; path: string; fromPath: string; toPath: string; paths: string[]; oursPaths: string[]; theirsPaths: string[];
  writes: { path: string; establishedParentId?: string; beforeParentId?: string; afterParentId?: string }[];
  contributors: MergeContributor[];
};
export type MergeOptions = {
  ours?: readonly Fragment[]; theirs?: readonly Fragment[];
  oursSpans?: ReadonlyMap<string, readonly Span[]>;
  authorize?: (fragment: Fragment, write: MergeProvenance) => boolean;
};
export type MergeResult = {
  tree: Tree; files: FileDelta[]; conflicts: MergeConflict[]; provenance: MergeProvenance[];
  comparedVersions: { base: string; ours: string; theirs: string };
};

type Side = 'ours' | 'theirs';
type Node = { entry: TreeEntry; parent: string; name: string; id?: string };
type Triple = { base?: Node; ours?: Node; theirs?: Node };
type Change = { fragment: Fragment; file: FileDelta; position: number };
type Lineage = Map<string, Change[]>;
type Interval = { start: number; end: number };
type MergePlan = Omit<MergeResult, 'comparedVersions'>;

const idKey = (id: string) => `id:${id}`;
const unique = (values: Iterable<string>) => [...new Set(values)];
const dir = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
const equalBytes = (a: TreeEntry, b: TreeEntry) => a.object === b.object && a.size === b.size;
const equalEntry = (a: TreeEntry, b: TreeEntry) => a.mode === b.mode && equalBytes(a, b);
const equalLocation = (a: Node, b: Node) => a.parent === b.parent && a.name === b.name;
const unchanged = (a: Node, b: Node) => equalLocation(a, b) && equalEntry(a.entry, b.entry);

function lineage(files: readonly Fragment[]): Lineage {
  const indexed: Lineage = new Map();
  for (const [position, fragment] of files.entries()) for (const file of fragment.files) {
    const keys = new Set([`path:${file.path}`]);
    for (const entry of [file.before, file.after]) if (entry?.fileId) keys.add(idKey(entry.fileId));
    const change = { fragment, file, position };
    for (const key of keys) {
      const changes = indexed.get(key);
      if (changes) changes.push(change);
      else indexed.set(key, [change]);
    }
  }
  return indexed;
}

// Start with coordinates in the side's final bytes and walk that file's operations backwards.
// Replacing part of an earlier write carries its preimage (and its earlier author) along.
function trace(index: Lineage, side: Side, node: Node | undefined,
  paths: readonly string[], query?: Interval[]): MergeContributor[] {
  const indexed = node?.id ? index.get(idKey(node.id)) : undefined;
  const changes = indexed ?? [...new Set(paths.flatMap(path => index.get(`path:${path}`) ?? []))].sort((a, b) => a.position - b.position);
  const chain = new Map<string, MergeContributor>();
  let ranges = query;
  for (let i = changes.length - 1; i >= 0; i--) {
    const { fragment, file } = changes[i]!;
    if (node?.id && !indexed && [file.before, file.after].some(entry => entry?.fileId && entry.fileId !== node.id)) continue;
    let hits = file.spans;
    if (ranges && hits) {
      const spans = hits;
      const matches = new Set<Span>();
      const translated: Interval[] = [];
      for (const range of ranges) {
        let shift = 0;
        let start: number | undefined, end: number | undefined;
        for (const span of spans) {
          const lo = span.outputStart, hi = span.outputEnd;
          if (lo > range.end) break;
          if (hi < range.start || (hi === range.start && hi !== lo && range.start !== range.end)) {
            shift = span.end - hi;
            continue;
          }
          if (lo === range.end && hi !== lo && range.start !== range.end) break;
          matches.add(span);
          start ??= Math.min(span.start, range.start + shift);
          end = span.end;
          shift = span.end - hi;
        }
        translated.push({ start: start ?? range.start + shift, end: Math.max(end ?? 0, range.end + shift) });
      }
      hits = [...matches];
      ranges = translated;
      if (!hits.length) continue;
    } else if (ranges) {
      // The add and remove of an identity can sort in either path order.
      // A move (or mode change) with unchanged bytes preserves coordinates.
      const paired = [changes[i - 1], changes[i + 1]].find(change => change?.fragment === fragment &&
        (!file.before ? change.file.before?.fileId === node?.id : !file.after && change.file.after?.fileId === node?.id));
      const before = file.before ?? paired?.file.before;
      const after = file.after ?? paired?.file.after;
      if (!before || !after || !equalBytes(before, after)) ranges = undefined;
    }
    const prior = chain.get(fragment.id);
    if (prior) {
      if (!prior.paths.includes(file.path)) prior.paths.unshift(file.path);
      if (hits && prior.spans) prior.spans.unshift(...hits);
      else delete prior.spans;
    } else {
      const { id, attemptId, ticketId, member, specRev, revision, seq, callId } = fragment;
      chain.set(id, { side, changeId: id, id, attemptId, ticketId, member, specRev, revision, seq, callId,
        paths: [file.path], ...(hits ? { spans: [...hits] } : {}) });
    }
  }
  return [...chain.values()].reverse();
}

function recordedSpans(before: TreeEntry, after: TreeEntry, changes: readonly FileDelta[], objects: ContributionObjects): Span[] | undefined {
  if (!before.object || !after.object || before.path !== after.path || Math.max(before.size, after.size) > 2 * 1024 * 1024) return;
  const matches = (a: TreeEntry, b: TreeEntry) => a.path === b.path && equalEntry(a, b) &&
    (!a.fileId || !b.fileId || a.fileId === b.fileId);
  const first = changes.findIndex(file => file.before && matches(before, file.before));
  if (first < 0 || changes.length - first > 256) return;
  const id = before.fileId ?? after.fileId ?? changes[first]!.before!.fileId;
  const start = objects.read(before);
  let previous = before, bytes = start;
  let result: readonly Span[] = [];
  let budget = 16 * 1024 * 1024;
  for (let i = first; i < changes.length; i++) {
    const file = changes[i]!;
    if (!file.before || !file.after?.object || !matches(previous, file.before) || file.after.path !== before.path ||
        file.before.fileId !== id || file.after.fileId !== id || file.after.size > 2 * 1024 * 1024 || (budget -= file.after.size) < 0) return;
    if (!equalBytes(file.before, file.after)) {
      if (!file.spans?.length) return;
      const output = objects.read(file.after);
      if (!provenSpans(bytes, output, file.spans) || result.length + file.spans.length > 16_384) return;
      result = result.length ? composeSpans(result, file.spans) : file.spans;
      if (!provenSpans(start, output, result)) return;
      bytes = output;
    }
    previous = file.after;
  }
  if (!matches(previous, after)) return;
  return result.filter(span => !start.subarray(span.start, span.end).equals(bytes.subarray(span.outputStart, span.outputEnd)));
}

function knownSpans(index: Lineage, node: TreeEntry, id: string | undefined, before: TreeEntry, objects: ContributionObjects) {
  const edits = id && index.get(idKey(id)) || index.get(`path:${node.path}`);
  if (edits) return recordedSpans(before, node, edits.map(edit => edit.file), objects);
}

export function mergeTrees(base: Tree, ours: Tree, theirs: Tree, objects: ContributionObjects, options: MergeOptions = {}): MergeResult {
  const deltas = [...treeDeltas(base, ours), ...treeDeltas(base, theirs)];
  const inPlace = deltas.length > 0 && deltas.every(file => file.before?.fileId &&
    file.before.fileId === file.after?.fileId && file.before.object && file.after.object);
  let plan: MergePlan;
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
    plan = compareTrees(scoped(base), scoped(ours), scoped(theirs), objects, options);
    if (plan.files.length) {
      // An in-place comparison proves only writes inside the selected scope.
      const tree = new Map(theirs);
      inheritBaselineIdentities(tree, base, ours, theirs);
      for (const file of plan.files) if (file.after) tree.set(file.path, file.after); else tree.delete(file.path);
      plan.tree = tree;
    } else plan.tree = theirs;
  } else plan = compareTrees(base, ours, theirs, objects, options);
  return { ...plan, comparedVersions: { base: treeHash(base), ours: treeHash(ours), theirs: treeHash(theirs) } };
}

function compareTrees(base: Tree, ours: Tree, theirs: Tree, objects: ContributionObjects, options: MergeOptions): MergePlan {
  const conflicts: MergeConflict[] = [];
  const failed = (): MergePlan => ({ tree: theirs, files: [], conflicts, provenance: [] });
  const history = { ours: lineage(options.ours ?? []), theirs: lineage(options.theirs ?? []) };
  const authors = (side: Side, node: Node | undefined, paths: readonly string[], spans?: Span[]) =>
    trace(history[side], side, node, paths, spans?.map(span => ({ start: span.outputStart, end: span.outputEnd })));
  const conflict = (kind: MergeConflict['kind'], reason: string, { base: b, ours: o, theirs: t }: Triple,
    extra: string[] = [], coordinates?: MergeConflict['coordinates']) => {
    const path = t?.entry.path ?? o?.entry.path ?? b?.entry.path ?? extra[0]!;
    const paths = unique([b?.entry.path, o?.entry.path, t?.entry.path, ...extra].filter((p): p is string => !!p));
    conflicts.push({ kind, reason, path, paths, fileId: b?.id ?? o?.id ?? t?.id,
      base: b?.entry ?? null, ours: o?.entry ?? null, theirs: t?.entry ?? null,
      ...(coordinates ? { coordinates, spans: coordinates.flatMap(pair => [...(pair.ours ? [pair.ours] : []),
        ...(pair.theirs ? [pair.theirs] : [])]) } : {}),
      contributors: [
        ...authors('ours', o ?? b, paths, coordinates?.flatMap(pair => pair.ours ?? [])),
        ...authors('theirs', t ?? b, paths, coordinates?.flatMap(pair => pair.theirs ?? [])),
      ],
    });
  };

  // V0 entries do not contain native IDs. The exact-path baseline bindings in checkpoint
  // entries/tombstones can supply them; an equal digest alone cannot authenticate an ID.
  const bindings = new Map<string, string>();
  const origin = [baselineIdentities(base), baselineIdentities(ours), baselineIdentities(theirs)];
  for (const [path, from] of base) {
    const a = ours.get(path), b = theirs.get(path);
    const ids = from.fileId ? [from.fileId] : [from.baseFileId, a?.baseFileId, b?.baseFileId, ...origin.map(ids => ids?.get(path))]
      .filter((id): id is string => !!id);
    if (new Set(ids).size > 1) conflict('identity', 'Checkpoint baseline identity bindings disagree.', {}, [path]);
    if (ids[0]) bindings.set(path, ids[0]);
  }
  function index(tree: Tree, side: 'base' | Side) {
    const nodes = new Map<string, Node>(), paths = new Map<string, string>();
    for (const [path, entry] of tree) {
      const from = base.get(path);
      const bound = bindings.get(path);
      const id = entry.fileId ?? (from && (tree === base || bound && entry.baseFileId === bound || equalEntry(entry, from)) ? bound : undefined);
      const key = id ? idKey(id) : `path:${path}`;
      const node: Node = { entry, id, name: path.slice(path.lastIndexOf('/') + 1), parent: '' };
      if (nodes.has(key)) conflict('identity', 'File identity is bound to more than one path.', { [side]: node }, [nodes.get(key)!.entry.path]);
      if (entry.path !== path) conflict('structure', 'Entry does not match its canonical path.', { [side]: node }, [path]);
      nodes.set(key, node);
      paths.set(path, key);
    }
    for (const node of nodes.values()) {
      const parent = dir(node.entry.path);
      if (!parent) continue;
      const key = paths.get(parent);
      if (!key || nodes.get(key)!.entry.mode !== directoryMode) {
        conflict('structure', 'Entry has no verified directory parent.', { [side]: node }, [parent]);
      } else node.parent = key;
    }
    return nodes;
  }
  const A = index(base, 'base'), B = index(ours, 'ours'), C = index(theirs, 'theirs');
  if (conflicts.length) return failed();
  const chosen = new Map<string, Node>();
  const mergedSpans = new Map<string, Span[]>();
  const oursOnly = new Map<string, Span[]>();
  const triple = (key: string): Triple => ({ base: A.get(key), ours: B.get(key), theirs: C.get(key) });
  for (const key of new Set([...A.keys(), ...B.keys(), ...C.keys()])) {
    const slots = triple(key);
    const { base: b, ours: o, theirs: t } = slots;
    if (!b) {
      if (o && t && (!o.id || !unchanged(o, t))) conflict('occupied', 'Independent or different creations claim the same identity or name.', slots);
      else chosen.set(key, (t ?? o)!);
      continue;
    }
    if (!o || !t) {
      const retained = o ?? t;
      if (retained && !unchanged(b, retained)) conflict('delete-modify', 'One side deleted or replaced a file the other side changed.', slots);
      continue;
    }
    if ([o, t].some(node => (node.entry.mode === directoryMode) !== (b.entry.mode === directoryMode))) {
      conflict('structure', 'A file and a directory cannot share the same identity.', slots);
      continue;
    }
    if (unchanged(b, o)) { chosen.set(key, t); continue; }
    if (unchanged(b, t)) { chosen.set(key, o); continue; }
    if (!b.id) {
      conflict('identity', 'Both sides changed a path without proof of common file identity.', slots);
      continue;
    }
    if (unchanged(o, t)) { chosen.set(key, t); continue; }
    const oursMoved = !equalLocation(b, o), theirsMoved = !equalLocation(b, t);
    if (oursMoved && theirsMoved && !equalLocation(o, t)) {
      conflict('move', 'The same file was moved to different destinations.', slots);
      continue;
    }
    if ([o, t].some(node => node.entry.path === b.entry.path && node.parent !== b.parent)) {
      conflict('identity', 'The file remained at the same path but its directory identity changed.', slots);
      continue;
    }
    const location = oursMoved && !theirsMoved ? o : t;
    const mode = o.entry.mode !== b.entry.mode ? o.entry.mode : t.entry.mode;
    let data = t.entry;
    if (equalBytes(b.entry, t.entry)) data = o.entry;
    else if (!equalBytes(o.entry, t.entry) && !equalBytes(b.entry, o.entry)) {
      if (Math.max(b.entry.size, o.entry.size, t.entry.size) > 2 * 1024 * 1024) {
        conflict('budget', 'Text comparison exceeds its proof budget.', slots);
        continue;
      }
      const result = mergeContent(objects.read(b.entry), objects.read(o.entry), objects.read(t.entry),
        { ours: options.oursSpans?.get(o.entry.path) ?? knownSpans(history.ours, o.entry, o.id, b.entry, objects),
          theirs: knownSpans(history.theirs, t.entry, t.id, b.entry, objects) });
      if (result.conflicts) {
        const kind = result.conflicts[0]!.reason;
        conflict(kind, kind === 'overlap' ? 'The changes overlap in the common preimage.' : `No proven text alignment (${kind}).`, slots, [],
          kind === 'overlap' ? result.conflicts.map(({ ours, theirs }) => ({ ours, theirs })) : undefined);
        continue;
      }
      const object = result.spans.length ? objects.write(result.bytes) : t.entry.object;
      data = { ...t.entry, object, size: result.bytes.length };
      mergedSpans.set(key, result.spans);
      oursOnly.set(key, result.oursOnly);
    }
    chosen.set(key, { ...location, entry: { ...data, mode } });
  }
  if (conflicts.length) return failed();

  const result: Tree = new Map();
  const finalPaths = new Map<string, string>();
  const occupants = new Map<string, string>();
  const resolving = new Set<string>();
  function install(key: string): string | undefined {
    const settled = finalPaths.get(key);
    if (settled) return settled;
    const node = chosen.get(key)!;
    if (resolving.has(key)) {
      conflict('move', 'Combined moves create a directory cycle.', triple(key));
      return;
    }
    resolving.add(key);
    const parent = node.parent ? chosen.get(node.parent) : undefined;
    const parentPath = parent && parent.entry.mode === directoryMode ? install(node.parent) : undefined;
    resolving.delete(key);
    if (node.parent && !parentPath) {
      conflict('structure', 'The chosen directory identity does not survive in the result.', triple(key));
      return;
    }
    const path = parentPath ? `${parentPath}/${node.name}` : node.name;
    checkPath(path);
    if (isControl(path)) throw new Error(`Control path in merge: ${path}`);
    const name = path.toUpperCase();
    const previous = occupants.get(name);
    if (previous !== undefined) {
      const claims = [triple(previous), triple(key)];
      const claimant = (side: Side) => claims.find(slot => slot[side]?.entry.path.toUpperCase() === name) ??
        claims.find(slot => slot[side] && (!slot.base || !unchanged(slot.base, slot[side]!)));
      const local = claimant('ours'), remote = claimant('theirs');
      conflict('occupied', 'The destination is occupied by a different file identity.',
        { base: local?.base ?? remote?.base, ours: local?.ours, theirs: remote?.theirs },
        [path, ...claims.flatMap(slot => slot.base ? [slot.base.entry.path] : [])]);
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
  inheritBaselineIdentities(result, base, ours, theirs);
  const files = treeDeltas(theirs, result);
  const writes = new Map(files.map(file => [file.path, file]));
  for (const prior of C.values()) {
    const delta = writes.get(prior.entry.path);
    if (delta?.before && !delta.before.fileId && prior.id) delta.before = { ...delta.before, fileId: prior.id };
  }
  const provenance: MergeProvenance[] = [];
  const byId = new Map((options.ours ?? []).map(fragment => [fragment.id, fragment]));
  for (const key of new Set([...chosen.keys(), ...C.keys()])) {
    const { base: b, ours: o, theirs: t } = triple(key);
    const from = t?.entry.path;
    const to = finalPaths.get(key);
    const paths = unique([from, to].filter((path): path is string => !!path && writes.has(path)));
    if (!paths.length) continue;
    const original = unique([b?.entry.path, o?.entry.path].filter((path): path is string => !!path));
    const path = to ?? from!;
    const range = o && b && equalLocation(o, b) && o.entry.path === b.entry.path && o.entry.mode === b.entry.mode &&
        !equalBytes(o.entry, b.entry) && history.ours.size
      ? oursOnly.get(key) ?? knownSpans(history.ours, o.entry, o.id, b.entry, objects) ??
        describeDelta({ path: o.entry.path, before: { ...b.entry, fileId: b.id }, after: { ...o.entry, fileId: o.id } }, objects).spans
      : undefined;
    const own = authors('ours', o ?? b, original, range);
    const incoming = authors('theirs', t ?? b, [t?.entry.path ?? path]);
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
      for (const author of own) if (!options.authorize(byId.get(author.id)!, row)) {
        conflict('authority', `Change ${author.id} cannot write the relocated path ${path}.`, triple(key), row.paths);
      }
    }
    if (from && from === to && mergedSpans.has(key)) writes.get(from)!.spans = mergedSpans.get(key);
  }
  if (conflicts.length) return failed();
  for (const file of files) if (!file.spans) Object.assign(file, describeDelta(file, objects));
  return { tree: files.length ? result : theirs, conflicts, files, provenance };
}

export type DraftRebase = MergeResult & {
  fragments: Fragment[];
  equivalent: string[];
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

function maskedCoordinate(point: number, masks: readonly Mask[]) {
  let offset = point;
  for (const mask of masks) {
    if (mask.end > point) break;
    offset += mask.base.length - (mask.end - mask.start);
  }
  return offset;
}

// Mask only byte ranges that the target has independently implemented. Replaying
// the original operations over the masks proves that no surviving author writes
// through an absorbed range or inherits someone else's effect.
function partialEquivalence(start: TreeEntry, work: TreeEntry, target: TreeEntry, files: readonly FileDelta[],
  incoming: Lineage, objects: ContributionObjects): Map<FileDelta, FileDelta | null> | undefined {
  if (!start.object || !work.object || !target.object || !start.fileId ||
      start.fileId !== work.fileId || start.fileId !== target.fileId ||
      Math.max(start.size, work.size, target.size) > 2 * 1024 * 1024) return;
  if (files.some(file => !file.spans?.length || !file.before || !file.after ||
      file.before.fileId !== start.fileId || file.after.fileId !== start.fileId ||
      file.before.mode !== start.mode || file.after.mode !== start.mode)) return;
  const base = objects.read(start);
  const comparison = mergeContent(base, objects.read(work), objects.read(target), {
    ours: recordedSpans(start, work, files, objects),
    theirs: knownSpans(incoming, target, target.fileId, start, objects),
  });
  if (comparison.conflicts || !comparison.equivalent.length) return;
  let masks: Mask[] = comparison.equivalent.map(span => ({ start: span.start, end: span.end, base: base.subarray(span.start, span.end) }));
  const filtered = new Map<FileDelta, FileDelta | null>();
  for (const file of files) {
    const before = objects.read(file.before!), after = objects.read(file.after!);
    if (!provenSpans(before, after, file.spans!)) return;
    const next = masks.map(mask => ({ ...mask }));
    const kept: Span[] = [];
    for (const span of file.spans!) {
      let absorbed = false;
      const delta = inserted(span) - width(span);
      for (const [i, mask] of masks.entries()) {
        const shifted = next[i]!;
        const point = span.start === span.end, empty = mask.start === mask.end;
        if (span.end < mask.start || (span.end === mask.start && !point && !empty)) {
          shifted.start += delta;
          shifted.end += delta;
        } else if (span.start > mask.end || (span.start === mask.end && !point && !empty)) {
          continue;
        } else if (mask.start <= span.start && span.end <= mask.end) {
          if (absorbed || point && !empty && (span.start === mask.start || span.start === mask.end)) return;
          absorbed = true;
          shifted.end += delta;
        } else return;
      }
      if (!absorbed) kept.push(span);
    }
    if (!kept.length) filtered.set(file, null);
    else {
      const preimage = projectedBytes(before, masks), postimage = projectedBytes(after, next);
      const spans = kept.map(span => ({ ...span, start: maskedCoordinate(span.start, masks), end: maskedCoordinate(span.end, masks),
        outputStart: maskedCoordinate(span.outputStart, next), outputEnd: maskedCoordinate(span.outputEnd, next) }));
      if (!provenSpans(preimage, postimage, spans)) return;
      filtered.set(file, { path: file.path, before: { ...file.before!, object: objects.write(preimage), size: preimage.length },
        after: { ...file.after!, object: objects.write(postimage), size: postimage.length }, spans });
    }
    masks = next;
  }
  return filtered;
}

function matchesPreimage(entry: TreeEntry | undefined, before: TreeEntry | null) {
  if (!entry || !before) return !entry && !before;
  return equalEntry(entry, before) && (!entry.fileId || !before.fileId || entry.fileId === before.fileId);
}

function proofFailure(fragment: Fragment | undefined, file: FileDelta | undefined, reason: string): MergeConflict {
  const path = file?.path ?? fragment?.files[0]?.path ?? '';
  const contributors = fragment ? trace(lineage([fragment]), 'ours', undefined, [path]) : [];
  return { kind: 'replay', reason, path, paths: path ? [path] : [], fileId: file?.after?.fileId ?? file?.before?.fileId,
    base: file?.before ?? null, ours: file?.after ?? null, theirs: null, contributors };
}

export function rebaseDrafts(base: Tree, work: Tree, target: Tree, fragments: readonly Fragment[],
  objects: ContributionObjects, options: MergeOptions = {}): DraftRebase {
  const overall = mergeTrees(base, work, target, objects, { ...options, ours: fragments, authorize: undefined });
  const failed = (conflicts: MergeConflict[]): DraftRebase => ({
    tree: work, fragments: [...fragments], equivalent: [], conflicts, files: [], provenance: [], comparedVersions: overall.comparedVersions,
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
  const incomingHistory = lineage(options.theirs ?? []);
  for (const [path, files] of byPath) {
    if (!pending.has(root(path)) && !blockedWhole.has(root(path))) {
      for (const file of files) filtered.set(file, null);
      continue;
    }
    const start = base.get(path), end = work.get(path), live = target.get(path);
    if (!start || !end || !live) continue;
    // V0 has no native IDs until the first verified preimage binds the path.
    const partial = partialEquivalence(start.fileId ? start : { ...start, fileId: files[0]?.before?.fileId }, end, live, files, incomingHistory, objects);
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
    const step = compareTrees(before, after, incoming, objects, { ...options, ours: [change] });
    if (step.conflicts.length) return failed(step.conflicts);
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
  return { ...overall, tree: rebased, fragments: next, equivalent };
}
