import { Database } from 'bun:sqlite';
import type { Baseline } from '../baseline/baseline.ts';
import { baselineIdentities, type FileDelta, type Tree } from '../collaboration/contribution-replay.ts';
import { acquireVersionPin, prepareRevisionDelta, releaseVersionPin, stagedRevisionEntries } from '../storage/version-store.ts';
import type { BaselineBinding, VersionParent } from '../storage/version-codec.ts';
import { discardStagedRevision, revisionEntries, stageRevision, type PreparedRevision, type RevisionReference } from '../workspace/branch-state.ts';
import { ContributionError } from '../workspace/checkpoints.ts';
import { sameImage } from './external-input.ts';
import { checkedControlSource, controlSource } from './real-scan-request.ts';

const neverAborted = new AbortController().signal;

/** Pins outlive the read transaction, rather than holding a WAL reader during compose, stage and disk verification. */
export async function withPublicationVersions<T>(baseline: Pick<Baseline, 'root' | 'tree' | 'rootIdentity'>, goalId: string, revisions: Iterable<string>,
  purpose: string, action: (db: Database) => T | Promise<T>): Promise<T> {
  const source = controlSource(baseline.root, baseline.rootIdentity);
  using db = new Database(source.file, { readwrite: true, strict: true });
  checkedControlSource(source);
  db.exec('PRAGMA busy_timeout=5000');
  const tokens = db.transaction(() => [...new Set(revisions)].map(revision =>
    acquireVersionPin(db, baseline, goalId, revision, { purpose }))).immediate();
  try { return await action(db); }
  finally { db.transaction(() => tokens.forEach(token => releaseVersionPin(db, token))).immediate(); }
}

/** Stage exact entry changes on the paths proved by the merge, with raw origin overrides kept separately. */
export function prepareMergedRevision(db: Database, baseline: BaselineBinding, revision: string, before: Tree, after: Tree,
  parent: Pick<VersionParent, 'goalId' | 'parent' | 'source'>, signal?: AbortSignal, mappingPaths?: ReadonlySet<string>): PreparedRevision {
  function* comparedPaths() {
    yield* before.keys();
    for (const path of after.keys()) if (!before.has(path)) yield path;
  }
  const files: FileDelta[] = [];
  for (const path of mappingPaths ?? comparedPaths()) {
    signal?.throwIfAborted();
    const old = before.get(path), next = after.get(path);
    if (old !== next && (!old || !next || !sameImage(old, next) || old.fileId !== next.fileId || old.baseFileId !== next.baseFileId)) {
      files.push({ path, before: old ?? null, after: next ?? null });
    }
  }
  const previous = baselineIdentities(before);
  const observed = baselineIdentities(after);
  let origins: Map<string, string> | undefined;
  if (observed && observed !== previous) for (const path of mappingPaths ?? observed.keys()) {
    signal?.throwIfAborted();
    const id = observed.get(path);
    if (id !== undefined && id !== previous?.get(path)) (origins ??= new Map()).set(path, id);
  }
  return prepareRevisionDelta(db, baseline, revision, files, parent, signal, undefined, origins);
}

/** Physical receipts bind raw path and content, not the parent version's provider identity. */
export function publicationDeltas(db: Database, baseline: Baseline, goalId: string, parent: string | RevisionReference,
  files: readonly FileDelta[]): FileDelta[] {
  const paths = files.map(file => file.path);
  const entries = typeof parent === 'string' ? revisionEntries(db, baseline, parent, paths, goalId) :
    stagedRevisionEntries(db, baseline, parent, paths);
  return files.map(({ path, before: planned, after }) => {
    const entry = entries.get(path);
    const before = entry?.path === path ? entry : null;
    if (!sameImage(before, planned)) {
      throw new ContributionError('STALE_REAL_INPUT', `The confirmed real preimage changed at ${path}.`, { path });
    }
    return { path, before, after };
  });
}

export async function withStagedPublication<T>(db: Database, versions: readonly PreparedRevision[],
  confirm: (staged: readonly RevisionReference[]) => T | Promise<T>, signal = neverAborted): Promise<T> {
  const staged: RevisionReference[] = [];
  let started = 0;
  let result: T;
  const discard = () => {
    for (let i = 0; i < started; ++i) {
      const { ref } = versions[i]!;
      discardStagedRevision(db, ref.revision, ref.goalId);
    }
  };
  try {
    for (const version of versions) {
      started++;
      staged.push(stageRevision(db, version, signal, () => {}));
    }
    result = await confirm(staged);
  } catch (error) {
    try { discard(); }
    catch (cleanup) {
      if (error instanceof Error && error.cause === undefined) error.cause = cleanup;
    }
    throw error;
  }
  discard();
  return result;
}
