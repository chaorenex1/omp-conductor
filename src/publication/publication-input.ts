import guidance from '../../prompts/guidance.json';
import { closeSync, fsyncSync, openSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { digest, identity, inspectRepository, stat } from '../baseline/baseline-git.ts';
import { readStable } from '../baseline/baseline-files.ts';
import type { Baseline } from '../baseline/baseline.ts';
import { ContributionError } from '../workspace/checkpoints.ts';

type RepositoryBinding = Pick<Baseline, 'root' | 'rootIdentity' | 'repository'>;

function checkedHead(baseline: RepositoryBinding): string {
  const actual = inspectRepository(baseline.root);
  if (actual.kind !== 'existing' || !actual.head || actual.rootIdentity !== baseline.rootIdentity ||
    !isDeepStrictEqual(actual.repository, baseline.repository)) {
    throw new ContributionError('STALE_GIT_INPUT', 'The repository or working tree identity changed.');
  }
  return actual.head;
}

function checkedIndex(path: string) {
  const info = stat(path);
  if (!info) return null;
  if (!info.isFile() || !info.ino) throw new ContributionError('STALE_GIT_INPUT', 'The real index is not a verified regular file.');
  return `${identity(info)}:${digest(readStable(path, info))}`;
}

export type PublicationGitInput = { head: string; index: string | null };

/** Snapshot only the read inputs used to classify an unsupported real filesystem object. */
export function readPublicationGitInput(baseline: RepositoryBinding): PublicationGitInput {
  return { head: checkedHead(baseline), index: checkedIndex(baseline.repository.indexPath) };
}

export function assertPublicationInput(baseline: RepositoryBinding, input: PublicationGitInput): void {
  if (checkedHead(baseline) !== input.head || checkedIndex(baseline.repository.indexPath) !== input.index) {
    throw new ContributionError('STALE_GIT_INPUT', 'Git HEAD or index changed while classifying a working path.');
  }
}

export type WorktreeMarker = { batchId: string; goalId: string; rootIdentity: string; runEpoch: number; scope: string };
export interface WorktreePublicationGuard { assertHeld(): void; release(): void; }
const markerName = 'omp-conductor-pending-publication';

function readMarker(path: string) {
  const info = stat(path);
  if (!info) return;
  if (!info.isFile() || info.size > 4096n || info.ino === 0n) {
    throw new ContributionError('RECOVERY_REQUIRED', 'The real worktree has an unrecognized publication guard.');
  }
  return { identity: identity(info), bytes: readStable(path, info).toString('utf8') };
}

export function assertWorktreePublicationClear(baseline: Pick<Baseline, 'repository'>): void {
  if (readMarker(join(baseline.repository.gitDir, markerName))) throw new ContributionError('RECOVERY_REQUIRED',
    'A durable publication guard still exists for this Git worktree; reconcile it before continuing.');
}

/** The real-worktree mutex must already be held. The Git directory is specific to this worktree. */
export function guardWorktreePublication(baseline: Baseline, marker: WorktreeMarker,
  isSettled: (batchId: string) => boolean): WorktreePublicationGuard {
  const path = join(baseline.repository.gitDir, markerName);
  const old = readMarker(path);
  if (old) {
    let origin: WorktreeMarker | undefined;
    try { origin = JSON.parse(old.bytes); } catch { /* An incomplete guard is still a guard. */ }
    if (origin?.goalId !== marker.goalId || origin.rootIdentity !== marker.rootIdentity || typeof origin.batchId !== 'string' ||
      !isSettled(origin.batchId) || readMarker(path)?.identity !== old.identity) {
      throw new ContributionError('RECOVERY_REQUIRED', guidance.reconcileGuard);
    }
    unlinkSync(path);
  }
  const bytes = JSON.stringify(marker);
  let fd: number;
  try { fd = openSync(path, 'wx', 0o600); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    throw new ContributionError('RECOVERY_REQUIRED', 'Another publication guard exists for this Git worktree.');
  }
  try {
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } finally { closeSync(fd); }
  return resumeWorktreePublication(baseline, marker);
}

/** Only the exact durable marker of the admitted intent may be resumed or removed. Hold the real-worktree mutex. */
export function resumeWorktreePublication(baseline: Baseline, marker: WorktreeMarker): WorktreePublicationGuard {
  const guard = existingWorktreePublication(baseline, marker);
  if (!guard) throw new ContributionError('RECOVERY_REQUIRED', 'The exact real-worktree publication guard is missing.');
  return guard;
}

export function existingWorktreePublication(baseline: Baseline, marker: WorktreeMarker): WorktreePublicationGuard | undefined {
  const path = join(baseline.repository.gitDir, markerName);
  const bytes = JSON.stringify(marker);
  const markerFile = readMarker(path);
  if (!markerFile) return;
  if (markerFile.bytes !== bytes) throw new ContributionError('RECOVERY_REQUIRED',
    'The real-worktree publication guard does not belong to this exact intent.');
  const assertHeld = () => {
    const current = readMarker(path);
    if (!current || current.identity !== markerFile.identity || current.bytes !== bytes) {
      throw new ContributionError('RECOVERY_REQUIRED', 'The durable real-worktree publication guard changed.');
    }
  };
  return { assertHeld, release() { assertHeld(); unlinkSync(path); } };
}
