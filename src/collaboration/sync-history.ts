import { visitVersionSources, type VersionSource } from '../storage/version-store.ts';
import { mainlineSteps } from '../publication/external-input.ts';
import { ContributionError, type LedgerTransaction } from '../workspace/checkpoints.ts';
import { pathKey, type FileDelta } from './contribution-replay.ts';

/** Exact paths, their ancestor closure, and rename counterpart IDs. */
export class SyncImpact {
  private readonly paths = new Set<string>();
  private readonly ancestors = new Set<string>();
  private readonly identities = new Set<string>();

  add({ path, before, after }: FileDelta) {
    const key = pathKey(path);
    this.paths.add(key);
    for (let slash = key.lastIndexOf('/'); slash !== -1; slash = key.lastIndexOf('/', slash - 1)) {
      const parent = key.slice(0, slash);
      if (this.ancestors.has(parent)) break;
      this.ancestors.add(parent);
    }
    if (before?.fileId) this.identities.add(before.fileId);
    if (after?.fileId) this.identities.add(after.fileId);
  }

  includes({ path, before, after }: FileDelta): boolean {
    const key = pathKey(path);
    if (this.paths.has(key) || this.ancestors.has(key) ||
      before?.fileId && this.identities.has(before.fileId) || after?.fileId && this.identities.has(after.fileId)) return true;
    for (let slash = key.lastIndexOf('/'); slash !== -1; slash = key.lastIndexOf('/', slash - 1)) {
      if (this.paths.has(key.slice(0, slash))) return true;
    }
    return false;
  }
}

type ReadScope = Pick<LedgerTransaction, 'board' | 'db' | 'key'>;
export type AppliedRealPaths = { revision: string; shared?: string; paths: string[] };
export type AppliedSyncPaths = { groupId: string; from: string; through: string; complete: string[]; real: AppliedRealPaths[] };

/** This source is sealed with the attached private root, not declared by the target or native request. */
export function partialSyncSource(evidence: AppliedSyncPaths): VersionSource {
  return { kind: 'group-sync-paths', id: JSON.stringify(evidence) };
}

export function readAppliedSyncPaths(tx: ReadScope, head: string): AppliedSyncPaths[] {
  const { baselineId, rootIdentity } = tx.board.workspace!;
  const result: AppliedSyncPaths[] = [];
  visitVersionSources(tx.db, { tree: baselineId!, rootIdentity }, tx.key.goalId, head, (revision, source) => {
    if (source.kind === 'handoff') return revision === `${source.id}:source`;
    if (source.kind === 'group-sync') return source.id === tx.key.groupId;
    if (source.kind !== 'group-sync-paths') return false;
    const evidence = JSON.parse(source.id) as AppliedSyncPaths;
    if (evidence.groupId !== tx.key.groupId) throw new ContributionError('AUDIT_UNKNOWN', 'The partial synchronization belongs to a different group.');
    result.push(evidence);
    return true;
  });
  return result;
}

/** Return shared step IDs positively installed on this exact raw path, including historical partial roots. */
export function installedPathInputs(tx: LedgerTransaction, groupHead: string, path: string): Set<string> {
  const revisions = new Set<string>();
  for (const evidence of readAppliedSyncPaths(tx, groupHead)) {
    for (const real of evidence.real) if (real.shared && real.paths.includes(path)) revisions.add(real.shared);
    if (!evidence.complete.includes(path)) continue;
    for (const step of mainlineSteps(tx.db, tx.board, evidence.from, evidence.through)) {
      if (step.files.some(file => file.path === path)) revisions.add('batchId' in step ? step.publishedRev : step.revision);
    }
  }
  return revisions;
}
