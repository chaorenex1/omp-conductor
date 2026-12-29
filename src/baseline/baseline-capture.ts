import type { Database } from 'bun:sqlite';
import { join } from 'node:path';
import type { RevisionReference } from '../storage/version-codec.ts';
import type { WorkspaceIntent, WorkspaceLease, WorkspaceStore } from '../storage/workspace-store.ts';
import { runBackground, type BackgroundProgress } from '../workspace/background.ts';
import { identity, stat, type GitRepository } from './baseline-git.ts';
import type { InitializationPlan, InitializationReceipt } from './baseline-init.ts';
import type { BaseEntry, Baseline, Exclusion } from './baseline.ts';

export type CaptureAuthority = WorkspaceLease & {
  id: string;
  root: string;
  rootIdentity: string;
  database: string;
  databaseIdentity: string;
  revision: number;
  watermark: number;
  head?: string;
  realRev?: string;
  coordinatorPid: number;
  recoveryToken?: string;
  intent?: WorkspaceIntent;
};

export type CaptureOperation = { kind: 'startup'; captureExisting: boolean } |
  { kind: 'initialize' | 'sealed'; approval: string };
export type CaptureRequest = { authority: CaptureAuthority; operation: CaptureOperation };
export type CaptureOptions = { signal?: AbortSignal; onProgress?: (progress: BackgroundProgress) => void; watermark?: number };
export type UnstagedCapture = { state: 'existing' | 'no-journal' | 'unsealed' };
export type CaptureResult = UnstagedCapture | { state: 'staged'; id: string };
export type AcceptedCapture = UnstagedCapture | { state: 'prepared'; initialization?: InitializationReceipt } |
  { state: 'proposal'; proposal: InitializationSummary };

export type InitializationSummary = Omit<InitializationPlan, 'include' | 'exclude'> & {
  includeCount: number;
  excludeCount: number;
  blockerCount: number;
};

export type InitializationReport = InitializationSummary & {
  include?: BaseEntry[];
  exclude?: Exclusion[];
  nextDetailOffset?: number;
};

export function initializationSummary(plan: InitializationPlan): InitializationSummary {
  const { include, exclude, blockers, ...identity } = plan;
  return { ...identity, blockers: blockers.slice(0, 8), includeCount: include.length, excludeCount: exclude.length,
    blockerCount: blockers.length };
}

export type BaselineSummary = {
  state: 'prepared';
  root: string;
  repository: string;
  scope: string;
  targetRef: string;
  head: string;
  headTree: string;
  index: string | null;
  tree: string;
  initialization?: InitializationReceipt;
  exclusionCount: number;
};

export function baselineSummary(baseline: Baseline): BaselineSummary {
  return { state: 'prepared', root: baseline.root, repository: baseline.repository.worktree, scope: baseline.repository.scope,
    targetRef: baseline.targetRef, head: baseline.head, headTree: baseline.headTree.tree, index: baseline.index.fingerprint,
    tree: baseline.workingTree.tree, initialization: baseline.initialization, exclusionCount: baseline.workingTree.exclusions.length };
}

export type StagedBaseline = Pick<Baseline, 'root' | 'rootIdentity' | 'targetRef' | 'head' | 'tree' | 'repository' | 'initialization'> & {
  headTree: string;
  gitStamp: string;
};
export type StagedReview = {
  kind: 'baseline'; baseline: StagedBaseline; summary: BaselineSummary; version?: RevisionReference; catalogIdentity?: string;
} |
  { kind: 'proposal'; summary: InitializationSummary } | { kind: 'version-stage'; tree: string };

export const baselinePayloadPrefix = 'capture:';

export function readBaselineRecord(db: Database, goalId: string,
  row = db.query<{ payload: string }, [string]>('SELECT payload FROM workspace_baselines WHERE goal_id=?').get(goalId)): { payload: string } | null {
  if (!row?.payload.startsWith(baselinePayloadPrefix)) return row;
  const id = row.payload.slice(baselinePayloadPrefix.length);
  const record = db.query<{ payload: string }, [string, string]>(
    'SELECT payload FROM workspace_baseline_payloads WHERE goal_id=? AND id=?').get(goalId, id);
  if (!record) throw new Error('The accepted baseline payload is missing.');
  return record;
}

/** Cheap final guard; full Git and working content verification belongs to the worker. */
export function gitBaselineStamp(repository: GitRepository, targetRef: string) {
  const { gitDir, commonDir, indexPath } = repository;
  return JSON.stringify([indexPath, join(gitDir, 'HEAD'), join(commonDir, targetRef), join(commonDir, 'packed-refs'),
    join(commonDir, 'reftable', 'tables.list')].map(path => {
    const info = stat(path);
    return info ? [identity(info), String(info.mode), String(info.size), String(info.mtimeNs), String(info.ctimeNs)] : null;
  }));
}

/** Only a request-bound reference crosses the worker boundary. */
export async function captureProject(store: WorkspaceStore, lease: WorkspaceLease, operation: CaptureOperation,
  options?: CaptureOptions, intent?: WorkspaceIntent): Promise<AcceptedCapture> {
  options?.signal?.throwIfAborted();
  const authority = store.reserveBaselineCapture(lease, intent, options?.watermark);
  try {
    const result = await runBackground<CaptureResult>(new URL('./baseline-worker.ts', import.meta.url), { authority, operation }, options ?? {});
    options?.signal?.throwIfAborted();
    if (result.state === 'staged') {
      if (result.id !== authority.id) throw new Error('Baseline capture returned a different reservation.');
      return store.acceptBaselineCapture(authority);
    }
    store.assertBaselineCapture(authority);
    return result;
  } finally {
    store.discardBaselineCapture(authority);
  }
}
