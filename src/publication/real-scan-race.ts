import type { Database } from 'bun:sqlite';
import { directoryMode } from '../baseline/baseline-files.ts';
import { pathKey } from '../collaboration/contribution-replay.ts';
import type { Board } from '../planning/model.ts';
import { inputIdentitiesDisjoint } from '../storage/input-history.ts';
import { realIndexChangesDisjoint } from '../storage/real-index.ts';
import { readVersionRefs, realVersionId } from '../storage/version-refs.ts';
import { versionChangesDisjoint } from '../storage/version-store.ts';
import type { InputScanRebase } from './real-scan-request.ts';

// A long or incomplete interval is cheaper and safer to sample again.
const maxRaceSteps = 32;

export function proveDisjointRealScan(db: Database, board: Board, original: InputScanRebase, signal: AbortSignal): boolean {
  const ws = board.workspace!;
  const refs = readVersionRefs(db, board);
  const { refs: expected, scope } = original;
  if (refs.goalId !== expected.goalId || refs.rootIdentity !== expected.rootIdentity || refs.baselineTree !== expected.baselineTree ||
      !ws.realIndex?.full || ws.inputHistory?.batch !== original.historyBatch) return false;
  const indexSteps = ws.realIndex.sequence - original.indexSequence;
  const identitySteps = ws.inputHistory.identitySequence - original.identitySequence;
  if (indexSteps < 0 || indexSteps > maxRaceSteps || identitySteps < 0 || identitySteps > maxRaceSteps) return false;

  const points = new Set(scope.points.map(pathKey));
  const subtrees = new Set(scope.subtrees.map(pathKey));
  const namespaces = new Set(scope.namespaces.map(pathKey));
  const memberships = new Set(scope.memberships.map(pathKey));
  const identities = new Set(scope.identities);
  if (subtrees.has('')) return false;
  const parent = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
  for (const path of memberships) points.add(path);
  for (const paths of [points, subtrees, namespaces]) for (const path of paths) {
    for (let ancestor = parent(path); ancestor && !points.has(ancestor); ancestor = parent(ancestor)) points.add(ancestor);
  }
  const touches = (path: string) => {
    if (points.has(path)) return true;
    for (let candidate = path; candidate; candidate = parent(candidate)) {
      if (subtrees.has(candidate)) return true;
    }
    return false;
  };
  const identityRead = (id: string | null | undefined) => id != null && identities.has(id);
  if (!realIndexChangesDisjoint(db, board, original.scan, original.indexSequence, (before, after) => {
    const key = pathKey(after.path);
    const old = before?.entry, next = after.entry;
    const wasDirectory = old?.mode === directoryMode, isDirectory = next?.mode === directoryMode;
    const bindingChanged = !!old !== !!next || wasDirectory !== isDirectory ||
      (!!old || !!next) && before?.path !== after.path || (before?.identity ?? null) !== after.identity;
    const directory = parent(key);
    if (bindingChanged && (memberships.has(directory) || namespaces.has(key) || namespaces.has(directory) ||
        scope.allDirectories && (wasDirectory || isDirectory))) return false;
    const timestampsChanged = before?.mtimeNs !== after.mtimeNs || before?.ctimeNs !== after.ctimeNs;
    if (timestampsChanged && isDirectory && (memberships.has(key) || namespaces.has(key))) return false;
    const changed = bindingChanged || before?.issue !== after.issue || old?.mode !== next?.mode ||
      old?.size !== next?.size || old?.object !== next?.object || old?.fileId !== next?.fileId ||
      old?.baseFileId !== next?.baseFileId || old?.revision !== next?.revision || !isDirectory && timestampsChanged;
    return !changed || !(touches(key) || namespaces.has(directory) || identityRead(before?.identity) || identityRead(after.identity));
  }, signal)) return false;

  if (!inputIdentitiesDisjoint(db, board, original.historyBatch, original.identitySequence,
    (path, id, prior) => {
      const key = pathKey(path);
      const directory = parent(key);
      return !(touches(key) || namespaces.has(key) || namespaces.has(directory) || memberships.has(directory) ||
        identityRead(id) || identityRead(prior));
    }, signal)) return false;

  for (const kind of ['shared', 'real'] as const) {
    signal.throwIfAborted();
    const steps = refs[kind].seq - expected[kind].seq;
    if (steps < 0 || steps > maxRaceSteps) return false;
    const old = expected[kind].revision, next = refs[kind].revision;
    if (old === next) {
      if (steps) return false;
      continue;
    }
    if (!steps) return false;
    const from = kind === 'real' ? realVersionId(refs.baselineTree, old) : old;
    const to = kind === 'real' ? realVersionId(refs.baselineTree, next) : next;
    if (!versionChangesDisjoint(db, refs, from, to, steps, ([path, before, after, originBefore, originAfter]) => {
      const key = pathKey(path), directory = parent(key);
      if (touches(key) || namespaces.has(key) || namespaces.has(directory)) return false;
      if (!memberships.has(directory)) return true;
      return !!before && !!after && (before[0] === directoryMode) === (after[0] === directoryMode) &&
        before[3] === after[3] && before[4] === after[4] && originBefore === originAfter;
    }, signal)) return false;
  }
  return true;
}
