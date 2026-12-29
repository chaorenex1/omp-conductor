import type { Baseline } from '../baseline/baseline.ts';
import type { Tree } from '../collaboration/contribution-replay.ts';
import type { Board } from '../planning/model.ts';
import type { WorkspaceState } from '../storage/workspace-store.ts';
import { ContributionError } from '../workspace/checkpoints.ts';
import { externalFiles, replayRealInputs, type ExternalInput, type RealInput } from './external-input.ts';
import type { Publication } from './publication-state.ts';

/** Embedded input data exists only in snapshots from before format 8. */
export type LegacyInputBoard = Board & {
  externalInputs?: ExternalInput[];
  realInputs?: RealInput[];
  workspace?: WorkspaceState & { realIdentities?: Record<string, string | null> };
};

export function legacyCurrentRealTree(board: LegacyInputBoard, baseline: Baseline,
  observe?: (step: RealInput, tree: Tree, applied: boolean) => void): Tree {
  return replayRealInputs(board.realInputs ?? [], baseline, board.workspace?.realRev, observe);
}

/** Format-4 mainline steps were verified against the real disk before they advanced. */
export function legacyInitialise(board: LegacyInputBoard, baseline: Baseline): void {
  const workspace = board.workspace!;
  if (!workspace.head || workspace.realRev) return;
  let previousRev = baseline.tree;
  const real: RealInput[] = [];
  for (const step of legacyMainlineSteps(board, baseline.tree, workspace.head)) {
    if ('batchId' in step) {
      // No-receipt legacy batches are synthetic shared revisions.
      if (step.diskReceipts.length) real.push({ previousRev, revision: step.publishedRev, files: step.files,
        writebackId: step.batchId, fragments: step.fragments });
      else continue;
    } else {
      const teamPaths = new Set(step.recovery?.files.map(file => file.path));
      if (teamPaths.size) {
        const revision = `${step.revision}:team`;
        real.push({ previousRev, revision, files: step.files.filter(file => teamPaths.has(file.path)),
          writebackId: step.recovery!.batchId, fragments: step.recovery!.fragments });
        previousRev = revision;
      }
      real.push({ previousRev, revision: step.revision, files: externalFiles(step) });
    }
    previousRev = real.at(-1)!.revision;
  }
  if (real.length) board.realInputs = real;
  workspace.realRev = previousRev;
  legacyCurrentRealTree(board, baseline);
}

export function legacyMainlineSteps(board: LegacyInputBoard, from: string, to: string): Array<Publication | ExternalInput> {
  if (from === to) return [];
  const next = new Map<string, { revision: string; step: Publication | ExternalInput }>();
  const known = new Set<string>();
  for (const steps of [board.publications ?? [], board.externalInputs ?? []]) for (const step of steps) {
    const revision = 'batchId' in step ? step.publishedRev : step.revision;
    if (revision === step.previousRev || next.has(step.previousRev) || known.has(revision)) {
      throw new ContributionError('AUDIT_UNKNOWN', 'Mainline revision history is ambiguous.');
    }
    known.add(revision);
    next.set(step.previousRev, { revision, step });
  }
  const result: Array<Publication | ExternalInput> = [];
  const visited = new Set<string>();
  for (let rev = from; rev !== to;) {
    if (visited.has(rev)) throw new ContributionError('AUDIT_UNKNOWN', 'Mainline revision history contains a cycle.');
    const step = next.get(rev);
    if (!step) throw new ContributionError('SYNC_GAP', 'No verified forward history reaches the requested mainline revision.');
    visited.add(rev);
    result.push(step.step);
    rev = step.revision;
  }
  return result;
}
