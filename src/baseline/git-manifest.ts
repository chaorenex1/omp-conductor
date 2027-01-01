import type { Database } from 'bun:sqlite';
import { assertObjectKey } from '../storage/content-object-files.ts';
import { committedNamespace, fileMode } from './baseline-files.ts';
import { digest, fold, order, worktreeBoundary } from './baseline-git.ts';
import type { BaseEntry, Baseline } from './baseline.ts';

type Binding = NonNullable<Baseline['gitBaseline']> & { manifest: string };
type Compact = Omit<Baseline, 'entries' | 'gitBaseline' | 'headTree' | 'index'> & {
  gitBaseline: Binding;
  headTree: Pick<Baseline['headTree'], 'tree'>;
  index: Pick<Baseline['index'], 'fingerprint'>;
};
type Sealed = Compact & { gitBaseline: Binding & { seal: string } };

// Worktrees sharing a common repository can use the same immutable scoped commit.
// Branch, index, worktree identity and the local rule file belong to the binding.
function manifestId({ repository, head }: Pick<Baseline, 'repository' | 'head'>) {
  const { commonDir, commonIdentity, objectFormat, scope } = repository;
  return digest(JSON.stringify([1, commonDir, commonIdentity, objectFormat, scope, head]));
}

function bindingSeal(goalId: string, record: Compact, payload: string) {
  if (!goalId) throw new Error('Missing Git baseline owner.');
  return digest(JSON.stringify([goalId, record, digest(payload)]));
}

function effectiveNamespace(headTree: Baseline['headTree'], overlay?: BaseEntry) {
  const namespace = committedNamespace(headTree.entries);
  if (overlay) {
    const original = namespace.get('.gitignore');
    if (overlay.path !== (original?.path ?? '.gitignore') || overlay.mode !== (original?.mode ?? fileMode) ||
        original?.object === null || !overlay.object) throw new Error('Invalid Git baseline .gitignore overlay.');
    assertObjectKey(overlay.object, overlay.size);
    namespace.set('.gitignore', overlay);
  }
  return namespace;
}

function validateCandidate(baseline: Baseline) {
  const { root, repository, head, headTree, index, entries, workingTree, tree, diskIdentities } = baseline;
  const oid = repository.objectFormat === 'sha1' ? /^[a-f0-9]{40}$/ : /^[a-f0-9]{64}$/;
  if (baseline.gitBaseline?.version !== 1 || workingTree.tree !== tree || index.entries.length || workingTree.origins.length ||
      workingTree.exclusions.length || (diskIdentities && Object.keys(diskIdentities).length) ||
      (head === null ? headTree.tree !== null || headTree.entries.length : !oid.test(head) || !headTree.tree || !oid.test(headTree.tree))) {
    throw new Error('Invalid Git baseline metadata.');
  }
  const internal = worktreeBoundary(root, repository.gitDir, repository.commonDir, repository.indexPath);
  let previous = '';
  for (const row of headTree.entries) {
    if (!row.object || !oid.test(row.oid) || row.path <= previous || internal(row.path)) {
      throw new Error(`Invalid Git manifest source: ${row.path}`);
    }
    assertObjectKey(row.object, row.size);
    previous = row.path;
  }
  const namespace = effectiveNamespace(headTree, baseline.gitBaseline.overlay);
  if (namespace.size !== entries.length || digest(JSON.stringify(entries)) !== tree) throw new Error('Invalid Git baseline tree.');
  previous = '';
  for (const row of entries) {
    const source = namespace.get(fold(row.path));
    if (!source || row.path <= previous || source.path !== row.path || source.mode !== row.mode ||
        source.object !== row.object || source.size !== row.size) throw new Error(`Git manifest differs at ${row.path}.`);
    previous = row.path;
  }
}

/** The caller writes the returned goal binding in this same capture transaction. */
export function encodeBaselineRecord(db: Database, baseline: Baseline, goalId: string): string {
  if (baseline.gitBaseline === undefined) return JSON.stringify(baseline);
  if (!db.inTransaction) throw new Error('Git manifest publication requires a capture transaction.');
  validateCandidate(baseline);
  const { entries, headTree, index, gitBaseline, ...metadata } = baseline;
  const manifest = manifestId(baseline);
  const payload = JSON.stringify(headTree);
  db.exec('CREATE TABLE IF NOT EXISTS workspace_git_manifests(id TEXT PRIMARY KEY, payload TEXT NOT NULL)');
  const existing = db.query<{ matches: number }, [string, string]>(
    'SELECT payload = ? AS matches FROM workspace_git_manifests WHERE id=?').get(payload, manifest);
  if (!existing) db.run('INSERT INTO workspace_git_manifests(id,payload) VALUES (?,?)', [manifest, payload]);
  else if (!existing.matches) throw new Error(`Conflicting shared Git manifest ${manifest}.`);
  const record: Compact = { ...metadata, gitBaseline: { ...gitBaseline, manifest }, headTree: { tree: headTree.tree },
    index: { fingerprint: index.fingerprint } };
  return JSON.stringify({ ...record, gitBaseline: { ...record.gitBaseline, seal: bindingSeal(goalId, record, payload) } });
}

function readSealedManifest(db: Database, stored: Sealed, goalId: string) {
  if (stored?.gitBaseline?.version !== 1 || stored.gitBaseline.manifest !== manifestId(stored)) {
    throw new Error('Invalid Git manifest binding.');
  }
  const { seal, ...binding } = stored.gitBaseline;
  const { manifest, ...gitBaseline } = binding;
  const shared = db.query<{ payload: string }, [string]>('SELECT payload FROM workspace_git_manifests WHERE id=?').get(manifest);
  if (!shared) throw new Error(`Missing shared Git manifest ${manifest}.`);
  if (seal !== bindingSeal(goalId, { ...stored, gitBaseline: binding }, shared.payload)) {
    throw new Error(`Corrupt Git manifest or baseline binding ${manifest}.`);
  }
  return { manifest, gitBaseline, payload: shared.payload };
}

/** Check the captured bytes inside acceptance without materializing the directory. */
export function verifyBaselineBinding(db: Database, payload: string, goalId: string): void {
  readSealedManifest(db, JSON.parse(payload) as Sealed, goalId);
}

export function expandBaselineRecord(db: Database, payload: string, goalId: string): string {
  // Avoid decoding a large historical worktree snapshot just to return it unchanged.
  if (!payload.includes('"gitBaseline"') && payload.includes('"entries"')) return payload;
  const stored = JSON.parse(payload) as Sealed & { entries?: BaseEntry[] };
  if (stored.gitBaseline === undefined && Array.isArray(stored.entries)) return payload;
  const { manifest, gitBaseline, payload: shared } = readSealedManifest(db, stored, goalId);
  const headTree = JSON.parse(shared) as Baseline['headTree'];
  const namespace = effectiveNamespace(headTree, gitBaseline.overlay);
  const entries = Array.from(namespace.values(), ({ path, mode, object, size }) => ({ path, mode, object, size })).sort(order);
  const { root, rootIdentity, repository, targetRef, head, tree, workingTree, worktreeCapabilities, diskIdentities, initialization } = stored;
  if (headTree.tree !== stored.headTree.tree || digest(JSON.stringify(entries)) !== tree || workingTree.tree !== tree) {
    throw new Error(`Git manifest ${manifest} does not reproduce the accepted tree.`);
  }
  // Preserve capture's JSON order: tree digests and recovery comparisons depend on it.
  return JSON.stringify({ root, rootIdentity, repository, targetRef, head, tree, entries, gitBaseline, headTree,
    index: { fingerprint: stored.index.fingerprint, entries: [] }, workingTree, worktreeCapabilities, diskIdentities, initialization } satisfies Baseline);
}

/** Only the authorized archive sweep calls this, after binding and verifying all retained goals. */
export function collectGitManifests(db: Database): void {
  if (!db.inTransaction) throw new Error('Git manifest collection requires the cleanup transaction.');
  // Keep staged as well as accepted bindings. A missing manifest id yields NULL and blocks deletion.
  db.exec(`DELETE FROM workspace_git_manifests WHERE id NOT IN (
    SELECT json_extract(payload,'$.gitBaseline.manifest') FROM workspace_baseline_payloads
    WHERE json_type(payload,'$.gitBaseline') IS NOT NULL)`);
}
