import { digest } from '../baseline/baseline-git.ts';
import type { FreezeRecord } from './freeze.ts';
import type { Board } from '../planning/model.ts';

declare module '../planning/model.ts' { interface Board { freeze?: FreezeRecord } }

export function freezeControlFingerprint(board: Board) {
  return digest(JSON.stringify(board.control ?? null));
}

/** Current delivery evidence is distinct from the immutable historical fact of a passed check. */
export function freezeVerificationCurrent(board: Board) {
  const freeze = board.freeze;
  const workspace = board.workspace;
  const binding = freeze?.binding;
  if (freeze?.state !== 'verified' || !binding || !workspace || workspace.runEpoch !== freeze.epoch ||
      workspace.head !== binding.mainRev || workspace.targetRef !== binding.targetRef ||
      (board.goalPlan?.revision ?? 0) !== binding.goalRev || (board.control?.feedback.at(-1)?.feedbackId ?? 0) !== binding.feedbackHigh ||
      binding.controlFingerprint !== freezeControlFingerprint(board) || board.publicationPending) return false;
  const groups = board.groups ?? [];
  return groups.length === binding.inputRevs.length && groups.every((group, index) => {
    const bound = binding.inputRevs[index];
    return bound?.groupId === group.groupId && bound.mainRev === group.syncedRev && bound.workRev === group.workRev && bound.planRev === group.planRev;
  });
}
