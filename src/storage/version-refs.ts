import type { Database } from 'bun:sqlite';
import type { Board } from '../planning/model.ts';
import { assertVersionExists } from '../workspace/branch-state.ts';
import { ContributionError } from '../workspace/checkpoints.ts';

const kinds = ['real', 'shared'] as const;
type Kind = typeof kinds[number];
type VersionPosition = { revision: string; seq: number };
type VersionScope = { goalId: string; baselineTree: string; rootIdentity: string };
export type VersionRefs = VersionScope & Record<Kind, VersionPosition>;

/** Preserve the logical real-input IDs while keeping the two histories distinct in the version store. */
export function realVersionId(baselineTree: string | undefined, revision: string): string {
  return revision === baselineTree ? revision : `real:${revision}`;
}

function binding(board: Board) {
  const ws = board.workspace;
  if (!ws?.baselineId || !ws.realRev || !ws.head) {
    throw new ContributionError('STALE_WORKSPACE', 'No confirmed workspace reference is bound to this goal.');
  }
  return { goalId: ws.goalId, baselineTree: ws.baselineId, rootIdentity: ws.rootIdentity, real: ws.realRev, shared: ws.head };
}

function exactVersion(db: Database, scope: VersionScope, kind: Kind, revision: string): void {
  assertVersionExists(db, scope, kind === 'real' ? realVersionId(scope.baselineTree, revision) : revision);
}

export function initializeVersionRefs(db: Database, board: Board, sequences: Record<Kind, number> = { real: 0, shared: 0 }): void {
  if (!db.inTransaction) throw new Error('Workspace references require the control transaction.');
  const scope = binding(board);
  db.exec(`CREATE TABLE IF NOT EXISTS workspace_refs (
    goal_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('real','shared')), baseline_tree TEXT NOT NULL,
    root_identity TEXT NOT NULL, revision TEXT NOT NULL, seq INTEGER NOT NULL CHECK(seq>=0), PRIMARY KEY(goal_id,kind)
  ) WITHOUT ROWID`);
  const insert = db.query('INSERT INTO workspace_refs VALUES (?,?,?,?,?,?)');
  for (const kind of kinds) {
    if (!Number.isSafeInteger(sequences[kind]) || sequences[kind] < 0) throw new Error('Invalid initial workspace reference sequence.');
    exactVersion(db, scope, kind, scope[kind]);
    insert.run(scope.goalId, kind, scope.baselineTree, scope.rootIdentity, scope[kind], sequences[kind]);
  }
}

export function readVersionRefs(db: Database, board: Board): VersionRefs {
  const { goalId, baselineTree, rootIdentity, ...projection } = binding(board);
  const rows = db.query<VersionPosition & { kind: Kind }, [string, string, string]>(
    'SELECT kind,revision,seq FROM workspace_refs WHERE goal_id=? AND baseline_tree=? AND root_identity=? ORDER BY kind')
    .all(goalId, baselineTree, rootIdentity);
  const [real, shared] = rows;
  if (rows.length !== 2 || real?.kind !== 'real' || shared?.kind !== 'shared' ||
      real.revision !== projection.real || shared.revision !== projection.shared ||
      !Number.isSafeInteger(real.seq) || !Number.isSafeInteger(shared.seq)) {
    throw new ContributionError('AUDIT_UNKNOWN', 'The authoritative workspace references do not match the goal projection.');
  }
  return { goalId, baselineTree, rootIdentity, real: { revision: real.revision, seq: real.seq },
    shared: { revision: shared.revision, seq: shared.seq } };
}

export function sameVersionRefs(current: VersionRefs, expected: VersionRefs): boolean {
  return current.goalId === expected.goalId && current.baselineTree === expected.baselineTree &&
    current.rootIdentity === expected.rootIdentity && kinds.every(kind => current[kind].revision === expected[kind].revision &&
      current[kind].seq === expected[kind].seq);
}

export function assertVersionRefs(db: Database, board: Board, expected: VersionRefs, code = 'STALE_REAL_INPUT'): void {
  if (!sameVersionRefs(readVersionRefs(db, board), expected)) throw new ContributionError(code,
    'The real or shared workspace reference moved after the operation was prepared.');
}

/** The caller attaches immutable versions and commits other publication evidence in this same transaction. */
export function advanceVersionRefs(db: Database, board: Board, expected: VersionRefs,
  next: Partial<Record<Kind, string>>): void {
  if (!db.inTransaction) throw new Error('Workspace references require the control transaction.');
  assertVersionRefs(db, board, expected);
  const scope = binding(board);
  const move = db.query(`UPDATE workspace_refs SET revision=?, seq=seq+1
    WHERE goal_id=? AND kind=? AND baseline_tree=? AND root_identity=? AND revision=? AND seq=?`);
  const pending = kinds.flatMap(kind => {
    const revision = next[kind];
    if (revision === undefined || revision === expected[kind].revision) return [];
    exactVersion(db, scope, kind, revision);
    if (expected[kind].seq >= Number.MAX_SAFE_INTEGER) throw new ContributionError('STALE_REAL_INPUT',
      'The workspace reference sequence is exhausted.');
    return [{ kind, revision }];
  });
  for (const { kind, revision } of pending) {
    if (move.run(revision, scope.goalId, kind, scope.baselineTree, scope.rootIdentity,
      expected[kind].revision, expected[kind].seq).changes !== 1) {
      throw new ContributionError('STALE_REAL_INPUT', 'The real or shared workspace reference could not be advanced.');
    }
  }
  if (next.real !== undefined) board.workspace!.realRev = next.real;
  if (next.shared !== undefined) board.workspace!.head = next.shared;
}
