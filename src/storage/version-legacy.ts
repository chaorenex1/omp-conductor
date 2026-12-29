import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Baseline } from '../baseline/baseline.ts';
import { overlayTree, portableDelta, treeHash, type Tree, type TreeEntry } from '../collaboration/contribution-replay.ts';
import { ContributionError } from '../workspace/checkpoints.ts';
import type { BaselineBinding } from './version-codec.ts';

type Overlay = { overlay: TreeEntry[]; tree: string };
type OverlayReference = { tree: string; chunks: number; entries: number; digest: string };
type LegacyBaseline = BaselineBinding & Pick<Baseline, 'entries'>;

/** Only format 2–9 migrations and original archive readers may decode this body. */
export function readRevisionPayload(db: Database, revision: string, payload: string): Overlay {
  const invalid = () => new ContributionError('AUDIT_UNKNOWN', `Published tree ${revision} has an incomplete or invalid revision body.`);
  const decode = (encoded: string): unknown => {
    try { return JSON.parse(encoded); }
    catch { throw invalid(); }
  };
  const ref = decode(payload) as Overlay | OverlayReference;
  if (!ref || typeof ref !== 'object' || typeof ref.tree !== 'string') throw invalid();
  if ('overlay' in ref) {
    if (!Array.isArray(ref.overlay)) throw invalid();
    return ref;
  }
  if (!Number.isSafeInteger(ref.chunks) || ref.chunks < 0 || !Number.isSafeInteger(ref.entries) || ref.entries < 0) throw invalid();
  const hash = createHash('sha256');
  const overlay: TreeEntry[] = [];
  let next = 0;
  for (const { position, payload: chunk } of db.query<{ position: number; payload: string }, [string]>(
    'SELECT position,payload FROM workspace_main_revision_chunks WHERE revision=? ORDER BY position').iterate(revision)) {
    if (position !== next++) throw invalid();
    hash.update(chunk).update('\n');
    const entries = decode(chunk);
    if (!Array.isArray(entries)) throw invalid();
    for (const entry of entries as TreeEntry[]) overlay.push(entry);
  }
  if (next !== ref.chunks || overlay.length !== ref.entries || hash.digest('hex') !== ref.digest) throw invalid();
  return { overlay, tree: ref.tree };
}

export function legacyRevisionTree(db: Database, baseline: LegacyBaseline, rev: string): Tree {
  if (rev === baseline.tree) return overlayTree(baseline.entries, []);
  const exists = db.query(`SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workspace_main_revisions'`).get();
  const row = exists ? db.query<{ payload: string }, [string, string, string, string]>(`SELECT payload FROM workspace_main_revisions
    WHERE revision=? AND baseline_tree=? AND working_tree=? AND root_identity=?`)
    .get(rev, baseline.tree, baseline.workingTree.tree, baseline.rootIdentity) : null;
  if (!row) throw new ContributionError('UNKNOWN_REVISION', `No published tree for ${rev}.`);
  const { overlay, tree } = readRevisionPayload(db, rev, row.payload);
  const result = overlayTree(baseline.entries, overlay);
  if (treeHash(result) !== tree) throw new ContributionError('AUDIT_UNKNOWN', `Published tree ${rev} disagrees with its immutable overlay.`);
  return result;
}

/** Predecessor upgrade steps still write their original format before the format-10 conversion. */
export function saveLegacyRevision(db: Database, baseline: LegacyBaseline, revision: string, tree: Tree): void {
  if (revision === baseline.tree) throw new ContributionError('REVISION_REUSED', 'The original baseline cannot be replaced.');
  const overlay = portableDelta(overlayTree(baseline.entries, []), tree).map(({ revision: _revision, ...entry }) => entry);
  const hash = createHash('sha256');
  const chunks: string[] = [];
  let entries: string[] = [], bytes = 2;
  const flush = () => {
    if (!entries.length) return;
    const chunk = `[${entries.join(',')}]`;
    hash.update(chunk).update('\n');
    chunks.push(chunk);
    entries = [];
    bytes = 2;
  };
  for (const entry of overlay) {
    const encoded = JSON.stringify(entry);
    const size = Buffer.byteLength(encoded) + 1;
    if (entries.length === 256 || bytes + size > 4 * 1024 * 1024) flush();
    entries.push(encoded);
    bytes += size;
  }
  flush();
  const payload = JSON.stringify({ tree: treeHash(overlayTree(baseline.entries, overlay)), chunks: chunks.length, entries: overlay.length,
    digest: hash.digest('hex') } satisfies OverlayReference);
  const write = () => {
    db.exec(`CREATE TABLE IF NOT EXISTS workspace_main_revisions (
      revision TEXT NOT NULL PRIMARY KEY, baseline_tree TEXT NOT NULL, working_tree TEXT NOT NULL,
      root_identity TEXT NOT NULL, payload TEXT NOT NULL
    ); CREATE TABLE IF NOT EXISTS workspace_main_revision_chunks (
      revision TEXT NOT NULL, position INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(revision,position)
    ) WITHOUT ROWID`);
    const row = db.query<{ baseline_tree: string; working_tree: string; root_identity: string; payload: string }, [string]>(
      'SELECT baseline_tree,working_tree,root_identity,payload FROM workspace_main_revisions WHERE revision=?').get(revision);
    if (row) {
      const prior = readRevisionPayload(db, revision, row.payload);
      if (row.baseline_tree !== baseline.tree || row.working_tree !== baseline.workingTree.tree || row.root_identity !== baseline.rootIdentity ||
          prior.tree !== treeHash(overlayTree(baseline.entries, overlay)) ||
          !isDeepStrictEqual(prior.overlay, chunks.flatMap(chunk => JSON.parse(chunk) as TreeEntry[]))) {
        throw new ContributionError('REVISION_REUSED', `The published revision ${revision} already identifies another tree.`);
      }
      return;
    }
    const insert = db.query('INSERT INTO workspace_main_revision_chunks VALUES (?,?,?)');
    for (const [i, chunk] of chunks.entries()) insert.run(revision, i, chunk);
    db.run('INSERT INTO workspace_main_revisions VALUES (?,?,?,?,?)', [revision, baseline.tree, baseline.workingTree.tree, baseline.rootIdentity, payload]);
  };
  if (db.inTransaction) write(); else db.transaction(write).immediate();
}
