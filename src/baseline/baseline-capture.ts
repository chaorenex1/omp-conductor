import type { Database } from 'bun:sqlite';
import { join } from 'node:path';
import type { RevisionReference } from '../storage/version-codec.ts';
import type { WorkspaceIntent, WorkspaceLease, WorkspaceState, WorkspaceStore } from '../storage/workspace-store.ts';
import { runBackground, type BackgroundProgress } from '../workspace/background.ts';
import { identity, stat, type GitRepository } from './baseline-git.ts';
import type { InitializationPlan, InitializationReceipt } from './baseline-legacy.ts';
import type { BaseEntry, Baseline, Exclusion } from './baseline.ts';
import { expandBaselineRecord } from './git-manifest.ts';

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
  bootstrapIdentity?: string;
  recoveryToken?: string;
  intent?: WorkspaceIntent;
};

export type CaptureRequest = { authority: CaptureAuthority; legacyDigest?: string };
export type ResumeRequest = Pick<WorkspaceState, 'root' | 'rootIdentity' | 'baselineId' | 'gitProtection'> & {
  lease: WorkspaceLease; databaseIdentity: string;
};
export type CaptureOptions = { signal?: AbortSignal; onProgress?: (progress: BackgroundProgress) => void; watermark?: number };
type UnstagedCapture = { state: 'no-journal' | 'unsealed' };
export type CaptureResult = UnstagedCapture | { state: 'staged'; id: string };
type PreparedCapture = { state: 'prepared'; initialization?: InitializationReceipt };
export type AcceptedCapture = UnstagedCapture | PreparedCapture;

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
  head: Baseline['head'];
  headTree: Baseline['headTree']['tree'];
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
  headTree: Baseline['headTree']['tree'];
  gitStamp: string;
  ignoreStamp?: string;
};
export type StagedReview = {
  kind: 'baseline'; baseline: StagedBaseline; summary: BaselineSummary; version?: RevisionReference; catalogIdentity?: string; bindingDigest?: string;
} | { kind: 'version-stage'; tree: string };

export const baselinePayloadPrefix = 'capture:';

export function readBaselineRecord(db: Database, goalId: string,
  row = db.query<{ payload: string }, [string]>('SELECT payload FROM workspace_baselines WHERE goal_id=?').get(goalId)): { payload: string } | null {
  if (!row?.payload.startsWith(baselinePayloadPrefix)) return row;
  const id = row.payload.slice(baselinePayloadPrefix.length);
  const record = db.query<{ payload: string }, [string, string]>(
    'SELECT payload FROM workspace_baseline_payloads WHERE goal_id=? AND id=?').get(goalId, id);
  if (!record) throw new Error('The accepted baseline payload is missing.');
  return { payload: expandBaselineRecord(db, record.payload, goalId) };
}

/** Cheap final guard; full Git and working content verification belongs to the worker. */
export function gitBaselineStamp(repository: GitRepository, targetRef: string) {
  const { worktree, gitDir, commonDir, indexPath } = repository;
  const paths = new Set([worktree, join(worktree, '.git'), gitDir, join(gitDir, 'commondir'), commonDir,
    indexPath, join(gitDir, 'HEAD'), join(commonDir, targetRef), join(commonDir, 'packed-refs'), join(commonDir, 'reftable', 'tables.list')]);
  return JSON.stringify(Array.from(paths, path => {
    const info = stat(path);
    if (!info) return null;
    // Directory timestamps also change on unrelated worktree writes and Git maintenance.
    return info.isDirectory() ? identity(info) : [identity(info), String(info.mode), String(info.size), String(info.mtimeNs), String(info.ctimeNs)];
  }));
}

export async function verifyResumedBaseline(store: WorkspaceStore, lease: WorkspaceLease, options?: CaptureOptions) {
  const request = store.read(({ workspace }, db): ResumeRequest => {
    const { root, rootIdentity, baselineId, gitProtection } = workspace!;
    const info = stat(db.filename);
    if (!info?.isFile() || !baselineId) throw new Error('The control database or retained baseline is missing.');
    return { root, rootIdentity, baselineId, gitProtection, lease, databaseIdentity: identity(info) };
  }, lease);
  await runBackground<void>(new URL('./baseline-resume-worker.ts', import.meta.url), request, options ?? {});
  options?.signal?.throwIfAborted();
  store.read(({ workspace }) => {
    if (workspace?.baselineId !== request.baselineId || workspace?.gitProtection !== request.gitProtection) {
      throw new Error('The retained Git baseline changed during source verification.');
    }
  }, lease);
}

export async function captureProject(store: WorkspaceStore, lease: WorkspaceLease, options?: CaptureOptions): Promise<PreparedCapture> {
  const result = await capture(store, lease, options);
  if (result.state !== 'prepared') throw new Error('Existing Git inputs were not staged.');
  return result;
}

/** Accept only a sealed legacy record for the stopped intent; never resume Git effects. */
export function captureLegacyBaseline(store: WorkspaceStore, lease: WorkspaceLease, digest: string, intent: WorkspaceIntent,
  options?: CaptureOptions): Promise<AcceptedCapture> {
  return capture(store, lease, options, intent, digest);
}

// Only a request-bound reference crosses the worker boundary.
async function capture(store: WorkspaceStore, lease: WorkspaceLease, options?: CaptureOptions,
  intent?: WorkspaceIntent, legacyDigest?: string): Promise<AcceptedCapture> {
  options?.signal?.throwIfAborted();
  const authority = store.reserveBaselineCapture(lease, intent, options?.watermark);
  try {
    const request: CaptureRequest = { authority, legacyDigest };
    const result = await runBackground<CaptureResult>(new URL('./baseline-worker.ts', import.meta.url), request, options ?? {});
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
