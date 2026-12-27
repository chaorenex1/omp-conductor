import type { Database } from 'bun:sqlite';
import { directoryMode } from '../baseline/baseline-files.ts';
import type { Baseline } from '../baseline/baseline.ts';
import { contributionObjects, describeDelta, overlayTree, treeDeltas,
  type FileDelta, type Fragment, type Tree, type TreeEntry } from '../collaboration/contribution-replay.ts';
import { mergeTrees } from '../collaboration/merge.ts';
import { revisionTree, saveRevision } from '../workspace/branch-state.ts';
import { ContributionError } from '../workspace/checkpoints.ts';
import type { Board } from '../planning/model.ts';
import { requireActiveAttempt, type SharedAssignment } from '../planning/plan.ts';
import { diskFingerprint } from './protected-disk.ts';
import type { PublicationGitInput } from './publication-input.ts';
import { pendingWritebackPaths, type Publication } from './publication-state.ts';
import { captureRealImages, type RealPathIssue } from './real-files.ts';
import { inputFragment } from './external-lineage.ts';
import type { WorkspaceIntent, WorkspaceLease, WorkspaceStore } from '../storage/workspace-store.ts';

/** Immutable non-team input verified in the protected original worktree. */
export interface ExternalInput {
  previousRev: string;
  revision: string;
  files: FileDelta[];
  identities: Record<string, string>;
  realRevision?: string;
  observed?: PublicationGitInput;
  observedByGroup?: string;
  /** Only migration uses this neutral transition from the old virtual head to the verified worktree. */
  cutover?: true;
  writeback?: { id: string; fragments: readonly Fragment[] };
  /** A recovery revision is an observation, not a successful publication of its old key. */
  recovery?: Pick<Publication, 'batchId' | 'files' | 'fragments' | 'diskReceipts' | 'attemptIds'>;
}

export function externalFiles(step: ExternalInput): FileDelta[] {
  if (!step.recovery && !step.writeback) return step.files;
  const team = new Set(step.recovery?.files.map(file => file.path) ??
    step.writeback?.fragments.flatMap(fragment => fragment.attemptId ? fragment.files.map(file => file.path) : []));
  return step.files.filter(file => !team.has(file.path));
}

declare module '../planning/model.ts' {
  interface Board {
    externalInputs?: ExternalInput[];
    realInputs?: RealInput[];
  }
}

declare module '../storage/workspace-store.ts' {
  interface WorkspaceState {
    realRev?: string;
    realIdentities?: Record<string, string | null>;
  }
}

export type RealInput = {
  previousRev: string; revision: string; files: FileDelta[]; writebackId?: string; fragments?: readonly Fragment[];
};

function advanceReal(tree: Tree, files: readonly FileDelta[]) {
  for (const { path, before, after } of files) {
    if (!sameImage(tree.get(path) ?? null, before)) {
      throw new ContributionError('STALE_REAL_INPUT', `The confirmed real preimage changed at ${path}.`, { path });
    }
    if (after) tree.set(path, after); else tree.delete(path);
  }
}

export function currentRealTree(board: Board, baseline: Baseline, observe?: (step: RealInput, tree: Tree, applied: boolean) => void): Tree {
  const tree = overlayTree(baseline.entries, []);
  let head = baseline.tree;
  for (const step of board.realInputs ?? []) {
    if (step.previousRev !== head) throw new ContributionError('AUDIT_UNKNOWN', 'The real input lineage is discontinuous.');
    observe?.(step, tree, false);
    advanceReal(tree, step.files);
    observe?.(step, tree, true);
    head = step.revision;
  }
  if (board.workspace?.realRev && head !== board.workspace.realRev) {
    throw new ContributionError('AUDIT_UNKNOWN', 'The real input lineage does not reach the confirmed revision.');
  }
  return tree;
}

/** Format-4 mainline steps were verified against the real disk before they advanced. Call only for a migrated baseline. */
export function initializeRealInputs(board: Board, baseline: Baseline): void {
  const workspace = board.workspace!;
  if (!workspace.head || workspace.realRev) return;
  let previousRev = baseline.tree;
  const real: RealInput[] = [];
  for (const step of mainlineSteps(board, baseline.tree, workspace.head)) {
    if ('batchId' in step) {
      // No-receipt legacy batches may be synthetic shared revisions in a fresh
      // format-5 store; migration alone calls this initializer for old data.
      if (step.diskReceipts.length) real.push({ previousRev, revision: step.publishedRev, files: step.files,
        writebackId: step.batchId, fragments: step.fragments });
      else continue;
    } else {
      const teamPaths = new Set(step.recovery?.files.map(file => file.path));
      if (teamPaths.size) {
        const revision = `${step.revision}:team`;
        real.push({ previousRev, revision, files: step.files.filter(file => teamPaths.has(file.path)),
          writebackId: step.recovery!.batchId, fragments: step.recovery!.fragments });
        previousRev = revision;
      }
      real.push({ previousRev, revision: step.revision, files: externalFiles(step) });
    }
    previousRev = real.at(-1)!.revision;
  }
  if (real.length) board.realInputs = real;
  workspace.realRev = previousRev;
  currentRealTree(board, baseline);
}

function compareRealChange(board: Board, db: Database, baseline: Baseline, previous: Tree, current: Tree, step: RealInput) {
  const ws = board.workspace!;
  const main = revisionTree(db, baseline, ws.head!);
  const objects = contributionObjects(baseline.root);
  // With no virtual-only publication, replaying an additional real delta
  // cannot contend with a separate shared layer.
  if (board.externalInputs?.some(step => step.cutover) || !board.publications?.some(batch => !batch.diskReceipts.length)) {
    return { main, tree: current, objects };
  }
  const steps = mainlineSteps(board, baseline.tree, ws.head!);
  // Logical IDs come from verified native checkpoints, not from disk inodes.
  // Reuse a proven binding for an unchanged namespace when composing by path.
  for (const [path, before] of previous) {
    if (before.fileId) continue;
    const after = current.get(path);
    const id = main.get(path)?.fileId ??
      steps.findLast(history => history.files.some(file => file.path === path && sameImage(file.before, before)))?.files
        .find(file => file.path === path)?.before?.fileId;
    if (!id) continue;
    previous.set(path, { ...before, fileId: id });
    if (after && (before.mode === directoryMode) === (after.mode === directoryMode)) current.set(path, { ...after, fileId: id });
  }
  const virtual = mergeTrees(previous, main, current, objects, {
    ours: steps.flatMap(history => 'batchId' in history ? history.fragments : history.writeback?.fragments ?? []),
    theirs: [inputFragment(step.revision, step.files)],
    preferTheirs: true,
  });
  if (virtual.conflicts.length) {
    throw new ContributionError('UNCONFIRMED_REAL_MERGE', 'Verified real inputs could not be safely composed with historical shared results.',
      { paths: [...new Set(virtual.conflicts.flatMap(conflict => conflict.paths))] });
  }
  return { main, tree: virtual.tree, objects };
}

function composeRealChange(board: Board, db: Database, baseline: Baseline, previous: Tree, current: Tree, step: RealInput): void {
  const { main, tree, objects } = compareRealChange(board, db, baseline, previous, current, step);
  const files = treeDeltas(main, tree).map(file => describeDelta(file, objects));
  const revision = crypto.randomUUID();
  const ws = board.workspace!;
  saveRevision(db, baseline, revision, tree);
  (board.externalInputs ??= []).push({ previousRev: ws.head!, revision, realRevision: step.revision, files, identities: {} });
  ws.head = revision;
}

export function assertRealPreimages(board: Board, baseline: Baseline, files: readonly FileDelta[]): void {
  if (!files.length) return;
  const real = currentRealTree(board, baseline);
  for (const file of files) if (diskFingerprint(real.get(file.path) ?? null) !== diskFingerprint(file.before)) {
    throw new ContributionError('STALE_REAL_INPUT', `The confirmed worktree preimage differs at ${file.path}.`, { path: file.path });
  }
}

/** Append the physically verified team result without recomposing the already verified merge. */
export function recordRealPublication(board: Board, baseline: Baseline,
  publication: Pick<Publication, 'batchId' | 'files' | 'fragments' | 'diskReceipts'>): void {
  const { batchId, files, fragments, diskReceipts } = publication;
  const byPath = new Map(files.map(file => [file.path, file]));
  const verified = new Set<string>();
  if (byPath.size !== files.length || diskReceipts.length !== files.length || diskReceipts.some(receipt => {
    const file = byPath.get(receipt.path);
    if (!file || verified.has(file.path) || receipt.beforeFingerprint !== diskFingerprint(file.before) ||
      receipt.afterFingerprint !== diskFingerprint(file.after)) return true;
    verified.add(file.path);
    return false;
  })) throw new ContributionError('RECOVERY_REQUIRED', 'The handoff receipt does not verify its exact physical effects.');
  const real = currentRealTree(board, baseline);
  advanceReal(real, files);
  if (!files.length) return;
  const ws = board.workspace!;
  (board.realInputs ??= []).push({ previousRev: ws.realRev ?? baseline.tree, revision: batchId, files, writebackId: batchId, fragments });
  ws.realRev = batchId;
  const identities = ws.realIdentities ??= Object.create(null);
  for (const receipt of diskReceipts) identities[receipt.path] = receipt.afterIdentity;
}

export function recordRecoveredExternalInput(board: Board, baseline: Baseline, input: ExternalInput): void {
  const files = externalFiles(input);
  if (!files.length) return;
  advanceReal(currentRealTree(board, baseline), files);
  const ws = board.workspace!;
  (board.realInputs ??= []).push({ previousRev: ws.realRev ?? baseline.tree, revision: input.revision, files });
  ws.realRev = input.revision;
  ws.realIdentities = Object.assign(Object.create(null), ws.realIdentities, input.identities);
}

export type RealInputSettlement = { issues: RealPathIssue[]; deferred: string[]; reservations?: string };
export type RealInputOptions = { signal?: AbortSignal; paths?: readonly string[]; namespaces?: readonly string[] } &
  ({ lease: WorkspaceLease; expert?: never } | { lease?: never; expert: { attempt: SharedAssignment; intent: WorkspaceIntent } });

export function settleRealInputs(store: WorkspaceStore, { lease, expert, signal, paths, namespaces }: RealInputOptions,
  baseline = store.baseline()): RealInputSettlement {
  if (lease) store.assertLease(lease);
  const authorize = (board: Board) => {
    if (!expert) return;
    const { attempt, intent } = expert;
    if (intent.goalId !== board.workspace!.goalId || intent.runEpoch !== board.workspace!.runEpoch ||
      intent.attemptId !== attempt.attemptId || intent.authRev !== attempt.authRev ||
      intent.mountGeneration !== attempt.generation || intent.rootIdentity !== attempt.rootIdentity) {
      throw new ContributionError('STALE_WORKSPACE', 'The handoff does not own the source attempt.');
    }
    requireActiveAttempt(board, attempt, intent.actorSid, true);
  };
  signal?.throwIfAborted();
  const start = store.read((board, db) => {
    authorize(board);
    return { board, pending: pendingWritebackPaths(board, db) };
  });
  const previous = currentRealTree(start.board, baseline);
  const confirmed = start.board.workspace!.realIdentities;
  const { images, issues, deferred } = captureRealImages(baseline, previous, start.pending, paths,
    start.board.workspace?.provider?.state === 'mounted' ? start.board.workspace.provider.mountRoot : undefined, signal, namespaces, confirmed);
  const changes: FileDelta[] = [];
  const identities: Record<string, string | null> = Object.create(null);
  const objects = contributionObjects(baseline.root);
  for (const [path, { entry, identity }] of images) {
    const before = previous.get(path) ?? null;
    const binding = Object.hasOwn(confirmed ?? {}, path) ? confirmed![path] : baseline.diskIdentities?.[path] ?? null;
    if (identity !== binding) identities[path] = identity;
    if (!sameImage(before, entry)) changes.push(describeDelta({ path, before, after: entry }, objects));
  }
  const settlement = { issues, deferred, reservations: deferred.length ? JSON.stringify([...start.pending].sort()) : undefined };
  if (!changes.length && !Object.keys(identities).length) return settlement;
  store.mutate((board, db) => {
    authorize(board);
    // Sampling is outside the transaction. A concurrent writer can acquire its
    // path reservation or change the confirmed real state before this commit.
    const ws = board.workspace!;
    if (ws.realRev !== start.board.workspace!.realRev ||
      [...pendingWritebackPaths(board, db)].some(path => !start.pending.has(path))) {
      throw new ContributionError('REAL_INPUT_RACE', 'The verified real input or a writeback reservation changed during reconciliation.');
    }
    if (changes.length) {
      const current = new Map(previous);
      advanceReal(current, changes);
      const step = { previousRev: ws.realRev ?? baseline.tree, revision: crypto.randomUUID(), files: changes };
      composeRealChange(board, db, baseline, previous, current, step);
      (board.realInputs ??= []).push(step);
      ws.realRev = step.revision;
    }
    ws.realIdentities = Object.assign(Object.create(null), confirmed, identities);
  }, lease);
  return settlement;
}

export function reconcileRealInputs(store: WorkspaceStore, options: RealInputOptions): RealInputSettlement {
  const settlement = settleRealInputs(store, options);
  if (settlement.issues.some(issue => !issue.excluded) || settlement.deferred.length && !options.paths) {
    throw new ContributionError('UNCONFIRMED_REAL_INPUT', 'Some real working paths could not yet be verified.', settlement);
  }
  return settlement;
}

/** Return the exact forward lineage, including non-team revisions without assigning an author. */
export function mainlineSteps(board: Board, from: string, to: string): Array<Publication | ExternalInput> {
  if (from === to) return [];
  const next = new Map<string, { revision: string; step: Publication | ExternalInput }>();
  const known = new Set<string>();
  for (const steps of [board.publications ?? [], board.externalInputs ?? []]) for (const step of steps) {
    const revision = 'batchId' in step ? step.publishedRev : step.revision;
    if (revision === step.previousRev || next.has(step.previousRev) || known.has(revision)) {
      throw new ContributionError('AUDIT_UNKNOWN', 'Mainline revision history is ambiguous.');
    }
    known.add(revision);
    next.set(step.previousRev, { revision, step });
  }
  const result: Array<Publication | ExternalInput> = [];
  const visited = new Set<string>();
  for (let rev = from; rev !== to;) {
    if (visited.has(rev)) throw new ContributionError('AUDIT_UNKNOWN', 'Mainline revision history contains a cycle.');
    const step = next.get(rev);
    if (!step) throw new ContributionError('SYNC_GAP', 'No verified forward history reaches the requested mainline revision.');
    visited.add(rev);
    result.push(step.step);
    rev = step.revision;
  }
  return result;
}

function sameImage(a: TreeEntry | null, b: TreeEntry | null) {
  return a?.mode === b?.mode && a?.size === b?.size && a?.object === b?.object;
}

