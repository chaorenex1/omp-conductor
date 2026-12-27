import type { Database } from 'bun:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { Baseline } from '../baseline/baseline.ts';
import { ContributionError, fragmentHistory, recordCheckpoint, replaceDrafts, unfinished, writeState,
  type LedgerTransaction } from './checkpoints.ts';
import { overlayTree, portableDelta, treeHash, type Fragment, type Tree, type TreeEntry } from '../collaboration/contribution-replay.ts';
import type { WorkspaceCheckpoint } from './workspace.ts';

function revisionSchema(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS workspace_main_revisions (
    revision TEXT NOT NULL PRIMARY KEY, baseline_tree TEXT NOT NULL, working_tree TEXT NOT NULL,
    root_identity TEXT NOT NULL, payload TEXT NOT NULL
  )`);
}

export function revisionTree(db: Database, baseline: Baseline, rev: string): Tree {
  if (rev === baseline.tree) return overlayTree(baseline.entries, []);
  revisionSchema(db);
  const row = db.query<{ payload: string }, [string, string, string, string]>(`SELECT payload FROM workspace_main_revisions
    WHERE revision=? AND baseline_tree=? AND working_tree=? AND root_identity=?`)
    .get(rev, baseline.tree, baseline.workingTree.tree, baseline.rootIdentity);
  if (!row) throw new ContributionError('UNKNOWN_REVISION', `No published tree for ${rev}.`);
  const { overlay, tree }: { overlay: TreeEntry[]; tree: string } = JSON.parse(row.payload);
  const result = overlayTree(baseline.entries, overlay);
  if (treeHash(result) !== tree) throw new ContributionError('AUDIT_UNKNOWN', `Published tree ${rev} disagrees with its immutable overlay.`);
  return result;
}

export function saveRevision(db: Database, baseline: Baseline, rev: string, tree: Tree): void {
  if (rev === baseline.tree) throw new ContributionError('REVISION_REUSED', 'The original baseline cannot be replaced.');
  const overlay = portableDelta(overlayTree(baseline.entries, []), tree).map(({ revision: _revision, ...entry }) => entry);
  const payload = JSON.stringify({ overlay, tree: treeHash(overlayTree(baseline.entries, overlay)) });
  revisionSchema(db);
  const inserted = db.run('INSERT INTO workspace_main_revisions VALUES (?,?,?,?,?) ON CONFLICT(revision) DO NOTHING',
    [rev, baseline.tree, baseline.workingTree.tree, baseline.rootIdentity, payload]);
  if (!inserted.changes) {
    const row = db.query<{ baseline_tree: string; working_tree: string; root_identity: string; payload: string }, [string]>(
      'SELECT baseline_tree, working_tree, root_identity, payload FROM workspace_main_revisions WHERE revision=?').get(rev)!;
    if (row.baseline_tree !== baseline.tree || row.working_tree !== baseline.workingTree.tree || row.root_identity !== baseline.rootIdentity ||
      !isDeepStrictEqual(JSON.parse(row.payload), JSON.parse(payload))) {
      throw new ContributionError('REVISION_REUSED', `The published revision ${rev} already identifies another tree.`);
    }
  }
}

/** Exchange the complete draft ledger and its working reference in the caller's publication/sync transaction. */
export function advanceBranch(tx: LedgerTransaction, rev: string, point: WorkspaceCheckpoint | undefined,
  pending: readonly Fragment[], equivalent: readonly string[],
  options: { realThrough?: string; superseded?: readonly string[] } = {}): void {
  const { group, state, epoch } = tx;
  const previous = fragmentHistory(tx);
  if (state.issue || unfinished(tx).length) throw new ContributionError('WRITERS_PENDING', 'Unresolved writes prevent a branch transition.');
  if (rev !== tx.board.workspace!.baselineId) {
    revisionSchema(tx.db);
    const row = tx.db.query(`SELECT 1 FROM workspace_main_revisions WHERE revision=? AND baseline_tree=? AND root_identity=?`)
      .get(rev, tx.board.workspace!.baselineId!, tx.board.workspace!.rootIdentity);
    if (!row) throw new ContributionError('UNKNOWN_REVISION', `No published tree for ${rev}.`);
  }
  if (!point && (group.view?.epoch === epoch || previous.length || pending.length || equivalent.length || state.fence?.kind === 'restore')) {
    throw new ContributionError('STALE_WORKSPACE', 'A mounted branch or a branch with drafts needs a confirmed checkpoint before advancing.');
  }
  if (point && (state.fence?.kind !== 'advance' || state.fence.epoch !== epoch || state.fence.generation !== group.mountGeneration ||
    group.view?.epoch !== epoch || (state.checkpoint && point.seq <= state.checkpoint.seq &&
    (point.seq !== state.checkpoint.seq || point.id !== state.checkpoint.id)))) {
    throw new ContributionError('STALE_WORKSPACE', 'The branch checkpoint is not from the current mount or is older than its confirmed reference.');
  }
  if (rev === group.head && !point) return;
  const changed = rev !== group.head || point?.id !== state.checkpoint?.id || !isDeepStrictEqual(previous, pending);
  const operationRefs = state.checkpoint?.operationRefs ?? [];
  replaceDrafts(tx, previous, pending, equivalent, rev, options.superseded);
  group.head = rev;
  if (options.realThrough) state.realThrough = options.realThrough;
  else {
    delete state.realThrough;
    group.syncedRev = rev;
  }
  if (point) {
    recordCheckpoint(tx, point, changed, operationRefs);
  } else {
    group.workRev++;
    state.restoreCheckpointId ??= state.checkpoint?.id;
    delete group.checkpointId;
    delete state.checkpoint;
    delete state.checkpointRef;
    writeState(tx);
  }
}
