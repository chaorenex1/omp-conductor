import { Database } from 'bun:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { readBaselineRecord } from '../baseline/baseline-capture.ts';
import { digest, directoryMode } from '../baseline/baseline-git.ts';
import type { Baseline } from '../baseline/baseline.ts';
import { contributionObjects, coversPath, diffSpans, inheritBaselineIdentitiesFrom, pathKey,
  treeDeltas, type ContributionObjects, type FileDelta, type Tree, type TreeEntry } from '../collaboration/contribution-replay.ts';
import { mergeBranchTrees, type MergeConflict, type MergeResult } from '../collaboration/merge.ts';
import type { Board } from '../planning/model.ts';
import { mainBranchId } from '../planning/names.ts';
import type { LogicalGroup } from '../planning/plan.ts';
import { withContentReader } from '../storage/content-objects.ts';
import { controlLocation } from '../storage/control-db.ts';
import { advanceVersionRefs, readVersionRefs } from '../storage/version-refs.ts';
import { assertVersionExists, confirmStagedRevision, discardStagedRevision, includeRevisionSubtrees, prepareRevisionDelta, revisionChanges,
  revisionEntries, revisionEntry, stageRevision, versionBaselineBinding, type BaselineBinding, type PreparedRevision,
  type RevisionReference } from '../storage/version-store.ts';
import type { WorkspaceLease, WorkspaceStore } from '../storage/workspace-store.ts';
import { captureBranchPoint, ledgerTransaction, mountedRoot, normalizedPaths, readLedger, recordCheckpoint, verifyRoot, writeState,
  type LedgerTransaction, type NativeRoot } from './checkpoints.ts';
import { ContributionError } from './contribution-error.ts';
import { readStoppedBranchCheckpoint } from './mount-mapping.ts';
import { nativeWorkspaceGroup, stoppedWorkspaceTail, WorkspaceTransportError, type Workspace, type WorkspaceCheckpoint,
  type WorkspaceTail } from './workspace.ts';

export type BranchSaveResult = { state: 'saved' | 'no_change'; head: string; paths: string[]; commitId?: string };
export type BranchPushResult = { state: 'merged' | 'no_change' | 'conflict'; head: string; paths: string[]; conflicts?: BranchConflict[] };
type ConflictContent = { path: string; object: string; size: number; text?: string; base64?: string; location?: string };
export type BranchConflict = Omit<MergeConflict, 'contributors' | 'realInput'> & {
  scope: 'main' | 'draft'; content: Partial<Record<'base' | 'ours' | 'theirs', ConflictContent>>;
};
export type BranchConflictInput = { base: string; source: string; main: string; conflicts: Omit<BranchConflict, 'content'>[] };

declare module '../planning/plan.ts' {
  interface LogicalGroup {
    fork?: string;
    pushedHead?: string;
    legacyDraft?: true;
  }
}

type DirectoryIds = [source: string, main: string][];

declare module './checkpoints.ts' {
  interface LedgerState {
    branchDirectoryIds?: DirectoryIds;
  }
}

export type BranchInstall = {
  token: string; epoch: number; generation: number; groupId: string; opKey: string; source: string; base: string;
  main: string; from: { id: string; seq: number }; mapping: string; revision: RevisionReference; paths: string[];
  overlay: TreeEntry[]; appliedPaths: string[]; directoryIds?: DirectoryIds;
};

type Authorize = (board: Board) => void;
type Root = NativeRoot;
type Kind = 'save' | 'push';
type ImageContext = { db: Database; baseline: BaselineBinding; goalId: string };
type Source = { groupId: string; head: string; base: string; fork: string; conflict?: BranchConflictInput; directoryIds?: DirectoryIds };
const noSignal = new AbortController().signal;
const stale = (message: string) => new ContributionError('STALE_WORKSPACE', message);
const parent = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
const names = (files: readonly FileDelta[]) => files.map(file => file.path).sort();

function current(board: Board, db: Database, groupId: string): LedgerTransaction {
  const tx = readLedger(board, db, groupId);
  if (!tx) throw stale(`No mounted branch is registered for ${groupId}.`);
  return tx;
}

function assertBranch(group: LogicalGroup) {
  if (!group.kind || group.legacyDraft || group.state === 'discarded' ||
      (group.kind !== 'main' && (group.kind !== 'branch' || !group.fork))) {
    throw stale(`${group.groupId} is not a current virtual branch.`);
  }
}

function image({ db, key }: LedgerTransaction): ImageContext {
  return { db, goalId: key.goalId, baseline: versionBaselineBinding(db, key.goalId) };
}

function rootMatches(tx: LedgerTransaction, root: Root): boolean {
  const now = mountedRoot(tx);
  return now.cwd === root.cwd && now.rootIdentity === root.rootIdentity && now.generation === root.generation && now.instance === root.instance;
}

function readOperation<T>(db: Database, goalId: string, groupId: string, kind: Kind, key: string, input: string): T | undefined {
  if (!db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workspace_branch_operations'").get()) return;
  const row = db.query<{ input: string; result: string }, [string, string, Kind, string]>(`SELECT input,result
    FROM workspace_branch_operations WHERE goal_id=? AND group_id=? AND kind=? AND op_key=?`).get(goalId, groupId, kind, key);
  if (!row) return;
  if (row.input !== input) throw new ContributionError('REPLAY_MISMATCH', 'This branch operation key already belongs to a different request.');
  return JSON.parse(row.result) as T;
}

function writeOperation(tx: LedgerTransaction, groupId: string, kind: Kind, key: string, input: string,
  result: BranchSaveResult | BranchPushResult, range?: Pick<Source, 'base' | 'head'>) {
  tx.db.exec(`CREATE TABLE IF NOT EXISTS workspace_branch_operations (
    goal_id TEXT NOT NULL, group_id TEXT NOT NULL, kind TEXT NOT NULL, op_key TEXT NOT NULL,
    input TEXT NOT NULL, result TEXT NOT NULL, accepted_range TEXT,
    PRIMARY KEY(goal_id,group_id,kind,op_key)
  ) WITHOUT ROWID`);
  tx.db.run('INSERT INTO workspace_branch_operations VALUES (?,?,?,?,?,?,?)',
    [tx.key.goalId, groupId, kind, key, input, JSON.stringify(result), range ? JSON.stringify(range) : null]);
}

function exactEntries(ctx: ImageContext, rev: string, paths: ReadonlySet<string>): Tree {
  const result = revisionEntries(ctx.db, ctx.baseline, rev, paths, ctx.goalId, true);
  if (process.platform === 'win32') for (const [path, entry] of result) {
    const exact = revisionEntry(ctx.db, ctx.baseline, rev, path, ctx.goalId);
    if (exact?.path !== path) result.delete(path);
    else if (entry !== exact) result.set(path, exact);
  }
  return result;
}

// Pushing does not switch the expert's view. Compare its saved images using
// only directory identities joined by a previously accepted push.
function sourceEntries(ctx: ImageContext, rev: string, paths: ReadonlySet<string>, directoryIds: ReadonlyMap<string, string>): Tree {
  const tree = exactEntries(ctx, rev, paths);
  if (directoryIds.size) for (const [path, entry] of tree) {
    if (entry.mode !== directoryMode || !entry.fileId) continue;
    const fileId = directoryIds.get(entry.fileId);
    if (fileId) tree.set(path, { ...entry, fileId });
  }
  return tree;
}

function treeAtPoint(ctx: ImageContext, point: WorkspaceCheckpoint, paths: ReadonlySet<string>): Tree {
  const tree = exactEntries(ctx, ctx.baseline.tree, paths);
  for (const entry of point.changes) if (paths.has(entry.path)) {
    if (entry.mode) tree.set(entry.path, entry); else tree.delete(entry.path);
  }
  return tree;
}

function equalImage(a: TreeEntry | undefined | null, b: TreeEntry | undefined | null) {
  return a && b ? a.mode === b.mode && a.size === b.size && a.object === b.object : !a && !b;
}

function pointChanges(ctx: ImageContext, head: string, point: WorkspaceCheckpoint): FileDelta[] {
  const paths = new Set(names(revisionChanges(ctx.db, ctx.baseline, ctx.baseline.tree, head, ctx.goalId, undefined, { explicitFileIds: true })));
  for (const entry of point.changes) paths.add(entry.path);
  const before = exactEntries(ctx, head, paths);
  return treeDeltas(before, treeAtPoint(ctx, point, paths), point.changes);
}

/** Compare durable evidence only; current mount activity can be newer than this checkpoint. */
export function recordedBranchDraft(board: Board, db: Database, groupId: string) {
  const tx = readLedger(board, db, groupId);
  const point = tx?.state.checkpoint;
  if (!tx?.group.kind || !point) return;
  return { checkpointId: point.id, seq: point.seq, paths: names(pointChanges(image(tx), tx.group.head, point)) };
}

/** Keep one rename together; include only the scaffolding needed for a selected child. */
function selectedFiles(files: readonly FileDelta[], paths: readonly string[] | undefined): FileDelta[] {
  if (paths === undefined) return files.slice();
  const byPath = new Map(files.map(file => [pathKey(file.path), file]));
  const byId = new Map<string, FileDelta[]>();
  for (const file of files) for (const entry of [file.before, file.after]) if (entry?.fileId) {
    const peers = byId.get(entry.fileId);
    if (peers) peers.push(file); else byId.set(entry.fileId, [file]);
  }
  const selected = new Set(files.filter(file => paths.some(path => coversPath(path, file.path))));
  for (const file of selected) {
    for (const entry of [file.before, file.after]) if (entry?.fileId) {
      for (const peer of byId.get(entry.fileId) ?? []) selected.add(peer);
    }
    if (file.after) for (let path = parent(file.path); path; path = parent(path)) {
      const scaffold = byPath.get(pathKey(path));
      if (scaffold?.after?.mode === directoryMode) selected.add(scaffold);
    }
    if (file.before?.mode === directoryMode && (!file.after || file.after.mode !== directoryMode ||
        file.before.fileId !== file.after.fileId)) {
      for (const child of files) if (coversPath(file.path, child.path)) selected.add(child);
    }
  }
  return [...selected].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

function prepareDelta(ctx: ImageContext, rev: string, before: string, files: readonly FileDelta[], kind: string, id: string,
  signal?: AbortSignal): PreparedRevision {
  // The merge can hydrate native IDs, but a sealed version delta requires the raw immutable preimage.
  const old = exactEntries(ctx, before, new Set(files.map(file => file.path)));
  const origins = new Map<string, string>();
  const changes = files.map(file => {
    const origin = file.after?.baseFileId ?? file.before?.baseFileId;
    if (origin) origins.set(file.path, origin);
    return { ...file, before: old.get(file.path) ?? null };
  });
  return prepareRevisionDelta(ctx.db, ctx.baseline, rev, changes,
    { goalId: ctx.goalId, parent: before, source: { kind, id } }, signal, undefined, origins);
}

function stage<T>(root: string, prepared: PreparedRevision, signal: AbortSignal | undefined,
  apply: (receipt: RevisionReference) => T, retain: (result: T) => boolean = () => false): T {
  using db = new Database(controlLocation(root).file, { readwrite: true, strict: true });
  db.exec('PRAGMA busy_timeout=5000');
  let keep = false;
  try {
    const receipt = stageRevision(db, prepared, signal ?? noSignal, () => {});
    const result = apply(receipt);
    keep = retain(result);
    return result;
  } finally {
    if (!keep) discardStagedRevision(db, prepared.ref.revision, prepared.ref.goalId);
  }
}

function advance(tx: LedgerTransaction, head: string, point: WorkspaceCheckpoint) {
  if (tx.group.kind === 'main' && head !== tx.group.head) {
    const refs = readVersionRefs(tx.db, tx.board);
    if (refs.shared.revision !== tx.group.head) throw stale('The mounted mainline and team reference differ.');
    advanceVersionRefs(tx.db, tx.board, refs, { shared: head });
  }
  const prior = tx.state.checkpoint;
  const latest = prior && prior.seq > point.seq ? prior : point;
  const changed = tx.group.head !== head || prior?.id !== latest.id;
  tx.group.head = tx.group.syncedRev = head;
  if (changed) recordCheckpoint(tx, latest, true, []);
  else if (tx.state.branchInstall === undefined) writeState(tx);
}

export async function saveBranch(store: WorkspaceStore, workspace: Workspace, lease: WorkspaceLease, groupId: string,
  contributor: string, paths: string[] | undefined, opKey: string, signal?: AbortSignal, authorize?: Authorize): Promise<BranchSaveResult> {
  const requested = paths?.length ? normalizedPaths(paths) : paths;
  const input = JSON.stringify(requested ?? null);
  const inspect = () => store.read((board, db) => {
    authorize?.(board);
    const replay = readOperation<BranchSaveResult>(db, lease.goalId, groupId, 'save', opKey, input);
    if (replay) return { replay };
    const tx = current(board, db, groupId);
    assertBranch(tx.group);
    if (tx.state.fence || tx.state.branchInstall) throw new ContributionError('WORKSPACE_BUSY', 'This branch has an installation in progress.');
    return { head: tx.group.head, root: mountedRoot(tx), rootPath: board.workspace!.root };
  }, lease);
  for (;;) {
    signal?.throwIfAborted();
    const attempt = inspect();
    if ('replay' in attempt) return attempt.replay!;
    const { head, root, rootPath } = attempt;
    const chosen = (point: WorkspaceCheckpoint) => store.read((board, db) => {
      const tx = current(board, db, groupId);
      return selectedFiles(pointChanges(image(tx), head, point), requested);
    }, lease);
    // A new parent may be saved as scaffolding without selecting unrelated children.
    const requiresScope = ({ path, before, after }: FileDelta) =>
      before || after?.mode !== directoryMode || !requested?.some(selected => coversPath(path, selected));
    let effective = requested;
    if (requested?.length) {
      const preflight = await captureBranchPoint(workspace, groupId, lease.runEpoch, root, [], false);
      effective = [...new Set([...requested, ...names(chosen(preflight).filter(requiresScope))])];
    }
    const point = await captureBranchPoint(workspace, groupId, lease.runEpoch, root, effective);
    const files = requested?.length === 0 ? [] : chosen(point);
    if (effective && files.some(file => requiresScope(file) && !effective.some(path => coversPath(path, file.path)))) continue;
    signal?.throwIfAborted();
    const prepared = files.length ? store.read((board, db) => prepareDelta(image(current(board, db, groupId)), crypto.randomUUID(), head,
      files, 'branch-commit', JSON.stringify([groupId, contributor]), signal), lease) : undefined;
    const confirm = (receipt?: RevisionReference): BranchSaveResult | undefined => store.mutate((board, db) => {
      signal?.throwIfAborted();
      authorize?.(board);
      const replay = readOperation<BranchSaveResult>(db, lease.goalId, groupId, 'save', opKey, input);
      if (replay) return replay;
      const tx = ledgerTransaction(board, db, groupId);
      assertBranch(tx.group);
      if (!rootMatches(tx, root)) throw stale('The mounted branch changed before save.');
      if (tx.group.head !== head || tx.state.branchInstall || tx.state.fence) return;
      if (receipt) confirmStagedRevision(db, receipt);
      const next = receipt?.revision ?? head;
      advance(tx, next, point);
      const result: BranchSaveResult = receipt ? { state: 'saved', head: next, paths: names(files), commitId: next }
        : { state: 'no_change', head, paths: [] };
      writeOperation(tx, groupId, 'save', opKey, input, result);
      return result;
    }, lease);
    const result = prepared ? stage(rootPath, prepared, signal, confirm) : confirm();
    if (result) return result;
  }
}

function sourceFor({ group, state }: LedgerTransaction): Source {
  assertBranch(group);
  if (group.kind !== 'branch' || !group.fork) throw stale('The team mainline cannot push to itself.');
  return { groupId: group.groupId, head: group.head, base: group.pushedHead ?? group.fork, fork: group.fork,
    conflict: state.branchConflict, directoryIds: state.branchDirectoryIds };
}

function unchangedSource(board: Board, db: Database, groupId: string, source: Source) {
  const tx = readLedger(board, db, groupId);
  return tx && isDeepStrictEqual(source, sourceFor(tx)) ? tx : undefined;
}

function contentFor(root: string, entry: TreeEntry | null): ConflictContent | undefined {
  if (!entry?.object) return;
  const { path, object, size } = entry;
  return withContentReader(root, reader => {
    const location = reader.locate(object, size);
    if (location.kind === 'loose') return { path, object, size, location: location.path };
    const bytes = reader.read(object, size);
    try {
      if (!bytes.includes(0)) return { path, object, size, text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
    } catch { /* binary data */ }
    return { path, object, size, base64: bytes.toString('base64') };
  });
}

function reportConflicts(root: string, scope: BranchConflict['scope'], conflicts: readonly MergeConflict[]): BranchConflict[] {
  return conflicts.map(({ contributors: _contributors, realInput: _real, ...conflict }) => ({ ...conflict, scope,
    content: { base: contentFor(root, conflict.base), ours: contentFor(root, conflict.ours), theirs: contentFor(root, conflict.theirs) },
  }));
}

function addPaths(paths: Set<string>, files: readonly FileDelta[], directories: Set<string>) {
  for (const file of files) {
    for (let path = file.path; path && !paths.has(path); path = parent(path)) paths.add(path);
    if (file.before?.mode === directoryMode && (file.after?.mode !== directoryMode ||
        file.before.fileId && file.after.fileId && file.before.fileId !== file.after.fileId)) directories.add(file.path);
  }
}

function modified(a: TreeEntry | null | undefined, b: TreeEntry | null | undefined) {
  return !equalImage(a, b) || !!a && !!b && !!a.fileId && !!b.fileId && a.fileId !== b.fileId;
}

function intersects(start: number, end: number, lo: number, hi: number) {
  return start === end || lo === hi ? start <= hi && lo <= end : start < hi && lo < end;
}

function resolvePrevious(ctx: ImageContext, objects: ContributionObjects, previous: BranchConflictInput, paths: ReadonlySet<string>, base: Tree,
  incoming: Tree, latest: Tree, joinedDirectories: Map<string, string>): MergeResult | undefined {
  const priorMain = exactEntries(ctx, previous.main, paths);
  const expertBase = sourceEntries(ctx, previous.source, paths, joinedDirectories);
  const accepted = new Map<string, { start: number; end: number }[]>();
  const replaced = new Set<string>();
  for (const conflict of previous.conflicts) {
    if (conflict.scope !== 'main') continue;
    const prior = conflict.ours, next = prior && incoming.get(prior.path);
    if (conflict.coordinates?.length && prior?.object && next?.object && prior.object !== next.object &&
        conflict.base && equalImage(conflict.base, base.get(conflict.base.path))) {
      const changes = diffSpans(objects.read(prior), objects.read(next));
      if (!Array.isArray(changes)) continue;
      const ranges: { start: number; end: number; edited: boolean }[] = [];
      for (const { ours, theirs } of conflict.coordinates) if (ours && theirs) {
        ranges.push({ start: Math.min(ours.start, theirs.start), end: Math.max(ours.end, theirs.end),
          edited: changes.some(edit => intersects(edit.start, edit.end, ours.outputStart, ours.outputEnd)) });
      }
      // A proof envelope may repeat a wide alignment alongside narrower spans.
      // Treat its connected coordinates as one region, not independent approvals.
      const approved = accepted.get(next.path) ?? [];
      const merged: typeof ranges = [];
      for (const range of [...approved.map(range => ({ ...range, edited: true })), ...ranges]
        .sort((a, b) => a.start - b.start || a.end - b.end)) {
        const last = merged.at(-1);
        if (last && range.start <= last.end) {
          last.end = Math.max(last.end, range.end);
          last.edited ||= range.edited;
        } else merged.push(range);
      }
      accepted.set(next.path, merged.filter(range => range.edited));
    } else if (!conflict.coordinates?.length && conflict.paths.some(path => modified(expertBase.get(path), incoming.get(path)))) {
      for (const path of conflict.paths) replaced.add(path);
    }
  }
  if (!accepted.size && !replaced.size) return;
  // Only previously reported regions can be resolved against historical main.
  // The resulting intent is merged normally against main's newer revisions.
  let comparison = priorMain;
  if (replaced.size) {
    comparison = new Map(priorMain);
    inheritBaselineIdentitiesFrom(comparison, [priorMain]);
    for (const path of paths) if ([...replaced].some(scope => coversPath(scope, path))) {
      if (base.has(path)) comparison.set(path, base.get(path)!); else comparison.delete(path);
    }
  }
  const resolved = mergeBranchTrees(base, incoming, comparison, objects, { joinedDirectories, resolveRanges: path => accepted.get(path) });
  return resolved.conflicts.length ? undefined : mergeBranchTrees(priorMain, resolved.tree, latest, objects, { joinedDirectories });
}

function installOverlay(ctx: ImageContext, point: WorkspaceCheckpoint, files: readonly FileDelta[]): TreeEntry[] {
  const existing = new Map<string, TreeEntry>(point.changes.map(entry => [entry.path, entry]));
  const baseline = exactEntries(ctx, ctx.baseline.tree, new Set(names(files)));
  const rebuilt = new Set<string>();
  for (const { path, before, after } of files) {
    const base = baseline.get(path);
    const origin = existing.get(path)?.baseFileId ?? before?.baseFileId ?? after?.baseFileId ?? base?.fileId;
    if (!after && !base || after && base && equalImage(after, base) && (!after.fileId || after.fileId === origin)) existing.delete(path);
    else existing.set(path, after ?? { path, mode: 0, size: 0, object: null, fileId: origin });
    if (base?.mode === directoryMode && after?.mode === directoryMode && after.fileId && after.fileId !== origin) rebuilt.add(path);
  }
  if (rebuilt.size) {
    const scope = new Set<string>();
    includeRevisionSubtrees(ctx.db, ctx.baseline, [ctx.baseline.tree], rebuilt, ctx.goalId, scope);
    const retained = exactEntries(ctx, ctx.baseline.tree, scope);
    for (const { path, after } of files) if (!after) retained.delete(path);
    for (const [path, entry] of retained) if (!existing.has(path)) {
      throw new ContributionError('AUDIT_UNKNOWN', `The replacement directory cannot retain a child without its native identity: ${entry.path}.`);
    }
  }
  return [...existing.values()];
}

function mapping(entries: readonly TreeEntry[]) {
  return digest(JSON.stringify([...entries].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
    .map(entry => [entry.path, entry.mode, entry.object, entry.size, entry.mode ? entry.fileId ?? null : null])));
}

function planPush(tx: LedgerTransaction, source: Source, point: WorkspaceCheckpoint, signal?: AbortSignal) {
  const ctx = image(tx);
  const { head } = tx.group;
  const objects = contributionObjects(tx.board.workspace!.root);
  const changes = (a: string, b: string) => revisionChanges(ctx.db, ctx.baseline, a, b, ctx.goalId, undefined, { explicitFileIds: true });
  const pending = changes(source.base, source.head);
  if (!pending.length) return {};
  const paths = new Set<string>(), directories = new Set<string>();
  addPaths(paths, pending, directories);
  addPaths(paths, changes(source.fork, head), directories);
  const draft = pointChanges(ctx, head, point);
  addPaths(paths, draft, directories);
  const previous = source.conflict?.base === source.base && source.conflict.source !== source.head ? source.conflict : undefined;
  if (previous) {
    addPaths(paths, changes(source.fork, previous.main), directories);
    addPaths(paths, changes(previous.source, source.head), directories);
  }
  const versions = [source.base, source.head, head, ...(previous ? [previous.main, previous.source] : [])];
  includeRevisionSubtrees(ctx.db, ctx.baseline, versions, directories, ctx.goalId, paths);
  const joinedDirectories = new Map(source.directoryIds);
  const base = sourceEntries(ctx, source.base, paths, joinedDirectories), ours = sourceEntries(ctx, source.head, paths, joinedDirectories);
  const main = exactEntries(ctx, head, paths);
  const direct = mergeBranchTrees(base, ours, main, objects, { joinedDirectories });
  const merged = direct.conflicts.length && previous
    ? resolvePrevious(ctx, objects, previous, paths, base, ours, main, joinedDirectories) ?? direct : direct;
  if (merged.conflicts.length) {
    const root = tx.board.workspace!.root;
    const conflicts = reportConflicts(root, 'main', merged.conflicts);
    return { conflicts, retryConflicts: direct === merged ? conflicts : reportConflicts(root, 'main', direct.conflicts) };
  }
  if (!merged.files.length) return { directoryIds: joinedDirectories.size ? [...joinedDirectories] : undefined };
  const work = treeAtPoint(ctx, point, paths);
  const rebased = draft.length ? mergeBranchTrees(main, merged.tree, work, objects, { joinedDirectories }) : merged;
  if (rebased.conflicts.length) return { conflicts: reportConflicts(tx.board.workspace!.root, 'draft', rebased.conflicts) };
  // If the coordinator already created this directory in a private draft,
  // seal its installed identity, not the expert's, without sealing draft children.
  if (draft.length && joinedDirectories.size) for (const file of merged.files) {
    const entry = file.after;
    if (file.before || entry?.mode !== directoryMode || !entry.fileId) continue;
    const fileId = joinedDirectories.get(entry.fileId);
    if (fileId) file.after = { ...entry, fileId };
  }
  const prepared = prepareDelta(ctx, crypto.randomUUID(), head, merged.files, 'branch-push',
    JSON.stringify([source.groupId, source.base, source.head]), signal);
  return { prepared, overlay: rebased.files.length ? installOverlay(ctx, point, rebased.files) : undefined,
    paths: names(merged.files), appliedPaths: names(rebased.files), directoryIds: joinedDirectories.size ? [...joinedDirectories] : undefined };
}

function matchesInstall(intent: BranchInstall, point: WorkspaceCheckpoint) {
  if (point.seq <= intent.from.seq) return false;
  if (point.seq === intent.from.seq + 1) return mapping(point.changes) === intent.mapping;
  const scope = new Set(intent.appliedPaths);
  const relevant = ({ path }: TreeEntry) => scope.has(path);
  return mapping(point.changes.filter(relevant)) === mapping(intent.overlay.filter(relevant));
}

function acceptPush(expert: LedgerTransaction, head: string, directoryIds?: DirectoryIds) {
  expert.group.pushedHead = head;
  if (directoryIds) expert.state.branchDirectoryIds = directoryIds;
  delete expert.state.branchConflict;
  writeState(expert);
}

function branchInstallResult(tx: LedgerTransaction, intent: BranchInstall, point: WorkspaceCheckpoint): BranchPushResult {
  if (tx.state.branchInstall?.token !== intent.token || tx.group.head !== intent.main || tx.group.mountGeneration !== intent.generation ||
      !matchesInstall(intent, point)) {
    throw new ContributionError('UNCONFIRMED_TAIL', 'The installed mainline does not match the reserved branch push.', { paths: intent.paths });
  }
  const expert = readLedger(tx.board, tx.db, intent.groupId);
  if (!expert || (expert.group.pushedHead ?? expert.group.fork) !== intent.base) throw stale('The branch push base changed during installation.');
  assertVersionExists(tx.db, readVersionRefs(tx.db, tx.board), intent.source);
  confirmStagedRevision(tx.db, intent.revision);
  acceptPush(expert, intent.source, intent.directoryIds);
  delete tx.state.branchInstall;
  advance(tx, intent.revision.revision, point);
  const result: BranchPushResult = { state: 'merged', head: intent.revision.revision, paths: intent.paths };
  writeOperation(tx, intent.groupId, 'push', intent.opKey, '', result, { base: intent.base, head: intent.source });
  return result;
}

function stoppedBranchPoint(tx: LedgerTransaction, tail: WorkspaceTail | null): WorkspaceCheckpoint | undefined {
  const { group, state, board } = tx;
  const { root, baselineId, nativeScope } = board.workspace!;
  if (!baselineId || !group.kind || group.legacyDraft || state.fence || state.issue || !tail?.id || tail.dirty ||
      tail.generation !== group.mountGeneration || tail.seq < (state.checkpoint?.seq ?? 0)) return;
  const intent = state.branchInstall;
  const record = readBaselineRecord(tx.db, tx.key.goalId);
  if (!record) return;
  const point = readStoppedBranchCheckpoint(root, baselineId, nativeWorkspaceGroup(group.groupId, nativeScope), tail,
    JSON.parse(record.payload) as Baseline);
  if (!intent || point.id === intent.from.id && point.seq === intent.from.seq || matchesInstall(intent, point)) return point;
}

export function stoppedBranchRecoverable(tx: LedgerTransaction, tail: WorkspaceTail | null): boolean {
  return !!stoppedBranchPoint(tx, tail);
}

export function settleStoppedBranch(tx: LedgerTransaction, tail: WorkspaceTail | null): boolean {
  const ws = tx.board.workspace!;
  if (!tail || stoppedWorkspaceTail(ws.root, ws.baselineId!, nativeWorkspaceGroup(tx.key.groupId, ws.nativeScope))?.fingerprint !== tail.fingerprint) return false;
  const point = stoppedBranchPoint(tx, tail);
  if (!point) return false;
  const intent = tx.state.branchInstall;
  if (intent && point.id !== intent.from.id) branchInstallResult(tx, intent, point);
  else {
    delete tx.state.branchInstall;
    advance(tx, tx.group.head, point);
  }
  return true;
}

const pushes = new WeakMap<WorkspaceStore, Promise<void>>();

export async function pushBranch(store: WorkspaceStore, workspace: Workspace, lease: WorkspaceLease, groupId: string,
  opKey: string, signal?: AbortSignal, authorize?: Authorize): Promise<BranchPushResult> {
  if (workspace.pushFromBranch) return workspace.pushFromBranch(opKey, signal);
  const prior = pushes.get(store);
  const result = (prior ?? Promise.resolve()).then(() => integrate(store, workspace, lease, groupId, opKey, signal, authorize));
  const tail = result.then(() => {}, () => {});
  pushes.set(store, tail);
  try { return await result; }
  finally { if (pushes.get(store) === tail) pushes.delete(store); }
}

async function integrate(store: WorkspaceStore, workspace: Workspace, lease: WorkspaceLease, groupId: string,
  opKey: string, signal?: AbortSignal, authorize?: Authorize): Promise<BranchPushResult> {
  const mainId = store.read(mainBranchId, lease);
  const mutate = <T>(apply: (tx: LedgerTransaction) => T) => store.mutate((board, db) => apply(ledgerTransaction(board, db, mainId)), lease);
  for (;;) {
    signal?.throwIfAborted();
    const plan = store.read((board, db) => {
      authorize?.(board);
      const replay = readOperation<BranchPushResult>(db, lease.goalId, groupId, 'push', opKey, '');
      if (replay) return { replay };
      const source = sourceFor(current(board, db, groupId));
      const main = current(board, db, mainId);
      assertBranch(main.group);
      if (main.state.fence) throw new ContributionError('WORKSPACE_BUSY', 'The mainline has a recovery operation in progress.');
      return { source, main: main.group.head, root: mountedRoot(main), rootPath: board.workspace!.root, pending: main.state.branchInstall };
    }, lease);
    if ('replay' in plan) return plan.replay!;
    const { root, source, main, rootPath, pending } = plan;
    if (pending) {
      const observed = await captureBranchPoint(workspace, mainId, lease.runEpoch, root, []);
      if (matchesInstall(pending, observed)) {
        mutate(tx => branchInstallResult(tx, pending, observed));
      } else if (observed.id === pending.from.id && observed.seq === pending.from.seq) {
        abandonInstall(store, lease, pending, rootPath);
      } else throw new ContributionError('UNCONFIRMED_TAIL', 'The interrupted push could not be matched to its native effect.', { paths: pending.paths });
      continue;
    }
    const point = await captureBranchPoint(workspace, mainId, lease.runEpoch, root, []);
    const compared = store.read((board, db) => {
      const tx = current(board, db, mainId);
      if (tx.group.head !== main || !unchangedSource(board, db, groupId, source)) return;
      return planPush(tx, source, point, signal);
    }, lease);
    if (!compared) continue;
    const reserve = (receipt?: RevisionReference): BranchPushResult | BranchInstall | undefined => mutate(tx => {
      signal?.throwIfAborted();
      authorize?.(tx.board);
      const replay = readOperation<BranchPushResult>(tx.db, lease.goalId, groupId, 'push', opKey, '');
      if (replay) return replay;
      const expert = unchangedSource(tx.board, tx.db, groupId, source);
      if (!rootMatches(tx, root)) throw stale('The mounted mainline changed before push.');
      if (!expert || tx.group.head !== main || tx.state.branchInstall || tx.state.fence) return;
      const conflicts = compared.conflicts;
      if (conflicts) {
        expert.state.branchConflict = { base: source.base, source: source.head, main,
          conflicts: (compared.retryConflicts ?? conflicts).map(({ content: _content, ...entry }) => entry) };
        writeState(expert);
        const result: BranchPushResult = { state: 'conflict', head: main, paths: [...new Set(conflicts.flatMap(conflict => conflict.paths))].sort(), conflicts };
        advance(tx, main, point);
        writeOperation(tx, groupId, 'push', opKey, '', result);
        return result;
      }
      if (receipt && compared.overlay) {
        const intent: BranchInstall = { token: crypto.randomUUID(), epoch: lease.runEpoch, generation: root.generation,
          groupId, opKey, source: source.head, base: source.base, main, from: { id: point.id, seq: point.seq },
          mapping: mapping(compared.overlay), revision: receipt, paths: compared.paths!, overlay: compared.overlay,
          appliedPaths: compared.appliedPaths!, directoryIds: compared.directoryIds };
        advance(tx, main, point);
        tx.state.branchInstall = intent;
        writeState(tx);
        return intent;
      }
      if (receipt) confirmStagedRevision(tx.db, receipt);
      const head = receipt?.revision ?? main;
      acceptPush(expert, source.head, compared.directoryIds);
      advance(tx, head, point);
      const result: BranchPushResult = { state: receipt ? 'merged' : 'no_change', head, paths: compared.paths ?? [] };
      writeOperation(tx, groupId, 'push', opKey, '', result, { base: source.base, head: source.head });
      return result;
    });
    const reserved = compared.prepared ? stage(rootPath, compared.prepared, signal, reserve, value => !!value && 'token' in value) : reserve();
    if (!reserved) continue;
    if ('state' in reserved) return reserved;
    if (!workspace.switchView) {
      abandonInstall(store, lease, reserved, rootPath);
      throw stale('The provider cannot install a mainline merge.');
    }
    let installed: WorkspaceCheckpoint;
    let issued = false;
    try {
      await verifyRoot(workspace, mainId, lease.runEpoch, root);
      issued = true;
      installed = await workspace.switchView(mainId, root.generation, point.seq, reserved.overlay);
    } catch (error) {
      if (error instanceof Error && 'code' in error && ['STALE', 'STALE_SEQUENCE', 'WRITERS_PENDING'].includes(String(error.code))) {
        abandonInstall(store, lease, reserved, rootPath);
        if (error.code === 'STALE' || error.code === 'STALE_SEQUENCE') continue;
        throw new ContributionError('WRITERS_PENDING', error.message, { paths: reserved.paths });
      }
      if (!issued) {
        abandonInstall(store, lease, reserved, rootPath);
        throw error;
      }
      if (error instanceof Error && 'code' in error && error.code === 'STALE_GENERATION') {
        abandonInstall(store, lease, reserved, rootPath);
        throw stale('The native mainline generation changed before push installation.');
      }
      if (error instanceof WorkspaceTransportError) {
        throw new ContributionError('UNCONFIRMED_TAIL', error.message, { paths: reserved.paths });
      }
      throw error;
    }
    return mutate(tx => branchInstallResult(tx, reserved, installed));
  }
}

function abandonInstall(store: WorkspaceStore, lease: WorkspaceLease, intent: BranchInstall, root: string) {
  const abandoned = store.mutate((board, db) => {
    const tx = ledgerTransaction(board, db, mainBranchId(board));
    if (tx.state.branchInstall?.token !== intent.token) return false;
    delete tx.state.branchInstall;
    writeState(tx);
    return true;
  }, lease);
  if (abandoned) {
    using db = new Database(controlLocation(root).file, { readwrite: true, strict: true });
    db.exec('PRAGMA busy_timeout=5000');
    discardStagedRevision(db, intent.revision.revision, lease.goalId);
  }
}
