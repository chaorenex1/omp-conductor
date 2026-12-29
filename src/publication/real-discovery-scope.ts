import type { Database } from 'bun:sqlite';
import { DiscoveryFlag, type DiscoveryCandidate } from '../host/discovery-wire.ts';
import type { Board } from '../planning/model.ts';
import { realIndexDiscoveryLookup, type DiscoveryLookup, type StagedDiscoveryIndex } from '../storage/real-index.ts';
import { discoveryCheckpoint, sameDiscoveryRoot } from '../storage/real-discovery-cursor.ts';
import { realPathBoundary } from './real-files.ts';
import type { InputScanRequest } from './real-scan-request.ts';

const limit = 256;
const byteLimit = 64 * 1024;
const lateLimit = 16_384;
const noBindings: readonly { path: string; directory: boolean }[] = [];
const rootBinding = [{ path: '', directory: true }] as const;
const parent = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));

type DiscoveryRanges = { paths?: readonly string[]; namespaces?: readonly string[] };
type DiscoveryScope = DiscoveryRanges & { resolvedNamespaces?: ReadonlySet<string>; checkpoint: boolean };
export type ResolveDiscoveryFence = (later: readonly DiscoveryCandidate[], bounded?: boolean) => DiscoveryRanges;

export function resolveRealDiscovery(db: Database, board: Board,
  { discovery, paths, namespaces }: InputScanRequest, signal: AbortSignal): DiscoveryScope {
  if (!discovery) return { paths, namespaces, checkpoint: false };
  const { candidates, source } = discovery;
  const ws = board.workspace!;
  const checkpoint = discoveryCheckpoint(board, discovery);
  const whole = (): DiscoveryScope => ({ checkpoint: !!checkpoint.cursor &&
    !candidates.some(candidate => candidate.flags & DiscoveryFlag.unclosed) });
  if (discovery.gap || paths?.includes('') || candidates.length > limit || !sameDiscoveryRoot(ws.rootIdentity, source.rootIdentity) ||
      source.rules !== 1 || discovery.cursor && !checkpoint.continuous) return whole();

  const lookup = realIndexDiscoveryLookup(db, board);
  if (checkpoint.continuous && !lookup?.complete) return whole();
  const scope = resolveCandidates(board, candidates, paths, namespaces, lookup, checkpoint.continuous, signal);
  return scope ? { ...scope, checkpoint: !!checkpoint.cursor } : whole();
}

/** Nameless candidates require an interval verified by the same uninterrupted subscription. */
export function resolveDiscoveryFence(db: Database, board: Board, later: readonly DiscoveryCandidate[], bounded: boolean,
  staged?: StagedDiscoveryIndex, signal?: AbortSignal): DiscoveryRanges {
  if (!later.length) return { paths: [] };
  if (later.length > (bounded ? lateLimit : limit) || !bounded && later.some(candidate => !candidate.path)) return {};
  const lookup = realIndexDiscoveryLookup(db, board, { staged, visibleOnly: true });
  if (!bounded && !lookup?.complete && later.some(candidate => candidate.fileId || candidate.parentId)) return {};
  let known: ReadonlySet<string> | undefined;
  if (later.length > limit) {
    if (!lookup?.complete) return {};
    const identities = new Set<string>();
    for (const { fileId, parentId } of later) {
      if (fileId) identities.add(fileId);
      if (parentId) identities.add(parentId);
    }
    known = lookup.knownIdentities(identities, 2 * limit);
    if (!known) return {};
  }
  return resolveCandidates(board, later, undefined, undefined, lookup, bounded, signal, known) ?? {};
}

function resolveCandidates(board: Board, candidates: readonly DiscoveryCandidate[], paths: readonly string[] | undefined,
  namespaces: readonly string[] | undefined, lookup: DiscoveryLookup | undefined, continuous: boolean, signal?: AbortSignal,
  known?: ReadonlySet<string>):
  Omit<DiscoveryScope, 'checkpoint'> | undefined {
  const ws = board.workspace!;
  const find = lookup?.find;
  const excluded = realPathBoundary({ root: ws.root, rootIdentity: ws.rootIdentity, repository: ws.repository! },
    ws.provider?.state === 'mounted' ? ws.provider.mountRoot : undefined);
  const points = new Set(paths), parents = new Set(namespaces), resolvedNamespaces = new Set<string>();
  const completeTopology = continuous && lookup?.complete === true;
  const bindings = new Map<string, { path: string; directory: boolean }[]>();
  let bytes = 0, ranges = 0;
  let unknownOpenWriter = false;
  let namespaceChange = false;
  for (const set of [points, parents]) for (const value of set) {
    bytes += Buffer.byteLength(value);
    ranges++;
  }
  function add(set: Set<string>, path: string): void {
    if (set.has(path)) return;
    ranges++;
    bytes += Buffer.byteLength(path);
    set.add(path);
  }
  function resolve(identity: string) {
    if (!identity) return noBindings;
    if (identity === ws.rootIdentity) return rootBinding;
    if (known && !known.has(identity)) return noBindings;
    let names = bindings.get(identity);
    if (!names) {
      names = find?.(identity, limit + 1);
      if (names) bindings.set(identity, names);
    }
    return names;
  }
  function namespace(path: string, complete: boolean): void {
    if (excluded(path)) return;
    if (!complete) resolvedNamespaces.delete(path);
    else if (!parents.has(path)) resolvedNamespaces.add(path);
    add(parents, path);
  }
  for (const { path, fileId, parentId, flags } of candidates) {
    signal?.throwIfAborted();
    const subtree = !!(flags & DiscoveryFlag.subtree);
    const unclosed = flags & DiscoveryFlag.unclosed;
    // Private paths never contribute a name, but a file can also have a public hard link.
    const hidden = !!path && excluded(path);
    const marker = hidden ? path.match(/^(.+)\/\.git$/i)?.[1] : undefined;
    const named = path && !hidden ? path : marker && !excluded(marker) ? marker : '';
    if (named && named.split('/').some(part => !part || part === '.' || part === '..' || part.includes('\0'))) return;
    if (!path && !fileId && !parentId) return;
    if (flags & DiscoveryFlag.uncertainMembership) return;
    if (!find && (fileId || parentId)) return;
    const aliases = resolve(fileId);
    const locations = resolve(parentId);
    if (!aliases || !locations || aliases.length > limit || locations.length > limit || locations.some(binding => !binding.directory)) return;
    if (!named && !aliases.length && !locations.length) {
      if (hidden && (!fileId || lookup?.complete)) continue;
      if (!completeTopology || !fileId || !parentId) return;
      // The catalog includes every visible ancestor, and the journal covers all
      // namespace changes. A new/moved-in ancestor must cross a known parent,
      // whose listing and new subtree are added by that boundary record.
      if (unclosed) unknownOpenWriter = true;
      continue;
    }
    if (unclosed || !path && fileId !== ws.rootIdentity && aliases.length && parentId && !locations.length) return;
    // Windows name-only live hints can be mixed with the bounded replay.
    // Only journal identity records establish that both move ends were delivered.
    const completeNames = completeTopology && !!(fileId || parentId);
    if (subtree || !aliases.length && !named) {
      namespaceChange = true;
      if (!hidden && !named && !locations.length && fileId !== ws.rootIdentity) return;
      for (const location of locations) namespace(location.path, completeNames);
      if (named && named === path) namespace(parent(named), completeNames);
    }
    for (const alias of aliases) {
      if (excluded(alias.path)) continue;
      if (!alias.path) {
        if (subtree) return;
        continue;
      }
      add(points, alias.path);
      if (subtree) namespace(parent(alias.path), completeNames);
    }
    if (named) add(points, named);
    if (ranges > limit || bytes > byteLimit) return;
  }
  // An unmatched writer with no indexed binding can still be under a newly
  // introduced ancestor. An ordinary fallback scan must not attest its close.
  if (unknownOpenWriter && namespaceChange || ranges > limit || bytes > byteLimit) return;
  const uncovered = (path: string) => {
    for (let dir = parent(path); dir; dir = parent(dir)) if (points.has(dir)) return false;
    return true;
  };
  return { paths: [...points].filter(uncovered).sort(),
    // Subtree traversal cannot replace pairing an incomplete rename: its other
    // endpoint may be in a namespace outside every explicitly requested path.
    namespaces: [...parents].filter(path => !resolvedNamespaces.has(path) || uncovered(path) && !points.has(path)).sort(),
    resolvedNamespaces };
}
