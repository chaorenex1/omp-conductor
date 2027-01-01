import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import type { Baseline } from '../baseline/baseline.ts';
import type { Tree } from '../collaboration/contribution-replay.ts';
import type { Board } from '../planning/model.ts';
import { ContributionError } from '../workspace/checkpoints.ts';
import { firstMerkleFormat, firstVersionGraphFormat, readControlBoard, type ControlGoal } from './control-db.ts';
import { visitMerklePages } from './merkle-pages.ts';
import { processOwnerState } from './process-identity.ts';
import { auditedJson, type RevisionReference } from './version-codec.ts';
import { readVersionRefs, realVersionId } from './version-refs.ts';
import { assertVersionRoot, importedVersionTree, importVersionRoot, visitLegacyVersionTrees } from './version-store.ts';

export const merkleUpgradeTable = 'workspace_merkle_upgrade_cursor';
const rootsTable = 'workspace_version_roots';
const graphTables = [
  ['workspace_version_baselines', 'goal_id'],
  ['workspace_versions', 'revision'],
  ['workspace_version_entries', 'revision,position'],
  ['workspace_version_stages', 'revision'],
  ['workspace_version_stage_chunks', 'revision,position'],
  ['workspace_version_snapshots', 'revision'],
  ['workspace_version_snapshot_entries', 'revision,position'],
  ['workspace_version_pins', 'token'],
  ['workspace_refs', 'kind'],
] as const;

/** A VACUUM backup's bytes include attempt-local state; only the original graph and its references identify a resumable source. */
export function prepareMerkleCutover(db: Database, source: Database, board: Board, baseline: Baseline | undefined,
  batch: string, snapshotDigest: string, registerBackup: (graphSource?: string) => void, assertSource: () => void,
  assertSourceObject: (object: string, size: number) => void): void {
  const { goalId } = board.workspace!;
  const invalid = (reason: string): never => { throw new ContributionError('AUDIT_UNKNOWN', `Goal ${goalId}: ${reason}.`); };
  const hasTable = source.query('SELECT 1 FROM sqlite_schema WHERE type=\'table\' AND name=?');
  if (!baseline) {
    for (const [table] of graphTables) if (hasTable.get(table) && source.query(`SELECT 1 FROM ${table} WHERE goal_id=? LIMIT 1`).get(goalId)) {
      invalid('The original version graph is missing its baseline');
    }
    registerBackup();
    return;
  }
  const originalBaseline = baseline;
  const refs = readVersionRefs(source, board);
  const hash = createHash('sha256').update(JSON.stringify([1, goalId, snapshotDigest, refs])).update('\n');
  for (const [table, order] of graphTables) {
    hash.update(table).update('\n');
    for (const row of source.query(`SELECT * FROM ${table} WHERE goal_id=? ORDER BY ${order}`).iterate(goalId)) {
      hash.update(JSON.stringify(row)).update('\n');
    }
  }
  const inputBatch = board.workspace!.inputHistory!.batch;
  for (const [table, order] of [
    ['workspace_input_history', 'batch'],
    ['workspace_input_steps', 'chain,ordinal'],
    ['workspace_input_sources', 'chain,ordinal,kind,position'],
  ] as const) {
    hash.update(table).update('\n');
    for (const row of source.query(`SELECT * FROM ${table} WHERE batch=? ORDER BY ${order}`).iterate(inputBatch)) {
      hash.update(JSON.stringify(row)).update('\n');
    }
  }
  const sourceDigest = hash.digest('hex');
  registerBackup(sourceDigest);
  const write = <T>(fn: () => T) => db.transaction(() => { assertSource(); return fn(); }).immediate();
  type Cursor = { revision: string; staged: number; root_seal: string };
  const completed = write(() => {
    db.exec(`CREATE TABLE IF NOT EXISTS ${merkleUpgradeTable} (
      goal_id TEXT NOT NULL, source_digest TEXT NOT NULL, revision TEXT NOT NULL,
      staged INTEGER NOT NULL CHECK(staged IN (0,1)), root_seal TEXT NOT NULL, upgrade_batch TEXT NOT NULL,
      PRIMARY KEY(goal_id,revision,staged)
    ) WITHOUT ROWID`);
    if (db.query(`SELECT 1 FROM ${merkleUpgradeTable} WHERE goal_id=? AND source_digest<>? LIMIT 1`).get(goalId, sourceDigest)) {
      // Only the new unpublished bindings belong to this attempt. Never discard old versions, even those not in the live refs.
      db.run(`DELETE FROM ${rootsTable} WHERE goal_id=?`, [goalId]);
      db.run(`DELETE FROM ${merkleUpgradeTable} WHERE goal_id=?`, [goalId]);
    }
    return new Map(db.query<Cursor, [string]>(`SELECT revision,staged,root_seal FROM ${merkleUpgradeTable}
      WHERE goal_id=?`).all(goalId).map(row => [`${row.staged}:${row.revision}`, row.root_seal]));
  });
  const prefix = db.query<{ seal: string; mapping: string }, [string, string]>(
    `SELECT seal,mapping FROM ${rootsTable} WHERE goal_id=? AND revision=?`);
  const visitedPages = new Set<string>();
  const visitor = {
    markPage(page: string) {
      if (visitedPages.has(page)) return false;
      visitedPages.add(page);
    },
    markObject: assertSourceObject,
  };
  function resume(revision: string, staged: boolean): boolean {
    const key = `${Number(staged)}:${revision}`;
    const seal = completed.get(key);
    if (seal === undefined) return false;
    const root = prefix.get(goalId, revision);
    if (!root || root.seal !== seal) return invalid(`The saved migration root for ${revision} changed`);
    assertVersionRoot(db, originalBaseline, revision, goalId, staged);
    visitMerklePages(db, [root.mapping], visitor, { revision });
    completed.delete(key);
    return true;
  }
  function store(revision: string, staged: boolean, tree?: Tree): void {
    write(() => {
      importVersionRoot(db, originalBaseline, revision, goalId, tree, staged);
      const root = prefix.get(goalId, revision);
      if (!root) return invalid(`The verified migration root for ${revision} is missing`);
      db.run(`INSERT INTO ${merkleUpgradeTable} VALUES (?,?,?,?,?,?)`, [goalId, sourceDigest, revision, Number(staged), root.seal, batch]);
    });
  }
  visitLegacyVersionTrees(source, baseline, goalId, (revision, tree) => store(revision, false, tree),
    revision => resume(revision, false) ? () => importedVersionTree(db, baseline, revision, goalId) : undefined);
  const stages = new Map<string, string | null>();
  for (const { revision, ref } of source.query<{ revision: string; ref: string }, [string]>(`SELECT revision,ref FROM workspace_version_stages
    WHERE goal_id=? AND sealed=1 ORDER BY revision`).iterate(goalId)) {
    stages.set(revision, auditedJson<RevisionReference>(ref, revision).parent);
  }
  const chain = new Set<string>();
  const order: string[] = [];
  for (const tip of stages.keys()) {
    for (let rev: string | null = tip; rev !== null && stages.has(rev); rev = stages.get(rev)!) {
      if (chain.has(rev)) invalid(`The original staged versions cycle at ${rev}`);
      chain.add(rev);
      order.push(rev);
    }
    for (let index = order.length - 1; index >= 0; index--) {
      const revision = order[index]!;
      if (!resume(revision, true)) store(revision, true);
      stages.delete(revision);
    }
    chain.clear();
    order.length = 0;
  }
  if (completed.size) invalid('The saved migration cursor refers to versions absent from its source');
  for (const revision of [baseline.tree, refs.shared.revision, realVersionId(baseline.tree, refs.real.revision)]) {
    assertVersionRoot(db, baseline, revision, goalId);
  }
  for (const { revision } of source.query<{ revision: string }, [string]>(
    'SELECT DISTINCT revision FROM workspace_version_pins WHERE goal_id=?').iterate(goalId)) {
    assertVersionRoot(db, baseline, revision, goalId);
  }
}

/** Archived goals retain the original graph, never patches from an abandoned cutover. */
export function archivedMerkleCutovers(db: Database): ReadonlySet<string> {
  const goals = new Set<string>();
  const hasTable = db.query('SELECT 1 FROM sqlite_schema WHERE type=\'table\' AND name=?');
  if (!hasTable.get(merkleUpgradeTable)) return goals;
  const ids = db.query<{ goal_id: string }, []>(`SELECT DISTINCT goal_id FROM ${merkleUpgradeTable}`).all();
  if (!ids.length) return goals;
  const fail = (): never => { throw new Error('Collection requires the interrupted Merkle migration to settle.'); };
  if (!hasTable.get('workspace_input_upgrades') || !hasTable.get(rootsTable)) return fail();
  type Owner = { backup: string | null; owner_pid: number; owner_identity: string; state: string };
  for (const { goal_id } of ids) {
    const matches = db.query<ControlGoal, [string]>(`SELECT id,goal_format AS format,snapshot FROM goals
      WHERE coalesce(json_extract(snapshot,'$.board.workspace.goalId'),json_extract(snapshot,'$.board.workspaceRemoved.goalId'))=? LIMIT 2`).all(goal_id);
    const [row] = matches;
    if (matches.length !== 1 || row?.format !== firstVersionGraphFormat) return fail();
    const archived = readControlBoard(row);
    const board = archived.workspaceRemoved?.historical ?? archived;
    const ws = board.workspace!;
    if (!board.closed || !ws.baselineId || ws.coordinator || ws.provider || ws.recovery ||
      board.publicationPending || board.delivery?.state === 'pending') return fail();
    if (db.query(`SELECT 1 FROM workspace_versions WHERE goal_id=?1 AND depth<0
      UNION ALL SELECT 1 FROM workspace_version_stages WHERE goal_id=?1 AND
      (json_type(ref,'$.proof') IS NOT NULL OR json_type(ref,'$.ref') IS NOT NULL) LIMIT 1`).get(goal_id)) return fail();
    const attempts = db.query<{ upgrade_batch: string }, [string]>(`SELECT DISTINCT upgrade_batch FROM ${merkleUpgradeTable}
      WHERE goal_id=?`).all(goal_id);
    for (const { upgrade_batch } of attempts) {
      const owner = db.query<Owner, [string, number, string, number, number]>(`SELECT backup,owner_pid,owner_identity,state
        FROM workspace_input_upgrades WHERE batch=? AND goal_row_id=? AND goal_id=? AND source_format=? AND target_format=?`)
        .get(upgrade_batch, row.id, goal_id, firstVersionGraphFormat, firstMerkleFormat);
      if (!owner?.backup || (owner.state !== 'abandoned' && (owner.state !== 'preparing' ||
        processOwnerState(owner.owner_pid, owner.owner_identity) !== 'stopped'))) return fail();
      const backup = JSON.parse(owner.backup) as { directory?: string; auditDigest?: string; pending?: unknown };
      if (!backup?.directory || backup.pending !== undefined || !/^[a-f0-9]{64}$/.test(backup.auditDigest ?? '')) return fail();
    }
    const mismatch = db.query(`SELECT 1 FROM ${rootsTable} r WHERE r.goal_id=?1 AND NOT EXISTS (
      SELECT 1 FROM ${merkleUpgradeTable} c WHERE c.goal_id=r.goal_id AND c.revision=r.revision AND c.root_seal=r.seal)
      UNION ALL
      SELECT 1 FROM ${merkleUpgradeTable} c WHERE c.goal_id=?1 AND c.staged=0 AND NOT EXISTS (
        SELECT 1 FROM ${rootsTable} r WHERE r.goal_id=c.goal_id AND r.revision=c.revision AND r.seal=c.root_seal) LIMIT 1`);
    if (mismatch.get(goal_id)) return fail();
    goals.add(goal_id);
  }
  return goals;
}

export function retireArchivedMerkleCutovers(db: Database, goals: ReadonlySet<string>): void {
  if (!db.inTransaction) throw new Error('Retiring Merkle migration roots requires the archive transaction.');
  const current = archivedMerkleCutovers(db);
  if (current.size !== goals.size || [...current].some(goal => !goals.has(goal))) {
    throw new Error('The interrupted Merkle migration changed before collection.');
  }
  for (const goal of goals) {
    db.run(`DELETE FROM ${rootsTable} WHERE goal_id=? AND EXISTS (SELECT 1 FROM ${merkleUpgradeTable} c
      WHERE c.goal_id=${rootsTable}.goal_id AND c.revision=${rootsTable}.revision AND c.root_seal=${rootsTable}.seal)`, [goal]);
    db.run(`UPDATE workspace_input_upgrades SET state='abandoned' WHERE goal_id=? AND state='preparing' AND batch IN
      (SELECT upgrade_batch FROM ${merkleUpgradeTable} WHERE goal_id=?)`, [goal, goal]);
    db.run(`DELETE FROM ${merkleUpgradeTable} WHERE goal_id=?`, [goal]);
  }
}

export function finishMerkleCutover(db: Database, goalId: string): void {
  if (db.query('SELECT 1 FROM sqlite_schema WHERE type=\'table\' AND name=?').get(merkleUpgradeTable)) {
    db.run(`DELETE FROM ${merkleUpgradeTable} WHERE goal_id=?`, [goalId]);
  }
}
