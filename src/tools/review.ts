import { addAbortListener } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Process } from '@oh-my-pi/pi-natives';
import { revisionTree } from '../workspace/branch-state.ts';
import { portableDelta, treeHash } from '../collaboration/contribution-replay.ts';
import { freezeReviewContext, freezeReviewSnapshot } from '../delivery/freeze.ts';
import { groupReviewContext } from '../planning/group-checks.ts';
import type { Board } from '../planning/model.ts';
import type { PlanReview } from '../planning/plan.ts';
import type { WorkspaceStore } from '../storage/workspace-store.ts';

export function pinnedReviewContext(board: Board, snapshotId: string) {
  return snapshotId.startsWith('freeze-') ? freezeReviewContext(board, snapshotId) : groupReviewContext(board, snapshotId);
}

export function pinnedReviewChanges(store: WorkspaceStore, review: PlanReview) {
  const freeze = freezeReviewSnapshot(store, review.snapshotId);
  if (freeze) {
    if (freeze.tree !== review.tree) throw new Error('The frozen review does not match its pinned tree.');
    return freeze.changes;
  }
  const baseline = store.baseline();
  return store.read((board, db) => {
    const candidate = groupReviewContext(board, review.snapshotId);
    if (candidate?.mainRev !== review.tree) {
      throw new Error('The independent review is no longer the current pinned candidate.');
    }
    const tree = revisionTree(db, baseline, review.tree);
    if (treeHash(tree) !== candidate.tree) throw new Error('The immutable review candidate does not match its recorded tree.');
    return portableDelta(revisionTree(db, baseline, baseline.tree), tree);
  });
}

async function collect(stream: ReadableStream<Uint8Array>, limit: number) {
  const decoder = new TextDecoder();
  let output = '';
  let remaining = limit;
  for await (const chunk of stream) {
    if (!remaining) continue;
    const next = chunk.subarray(0, remaining);
    output += decoder.decode(next, { stream: true });
    remaining -= next.byteLength;
  }
  return output + decoder.decode();
}

/** Only a launcher-configured executable may act in a pinned review. Its writable scratch is per call. */
export async function runPinnedCheck(argv: string[], cwd: string, signal?: AbortSignal) {
  const deadline = AbortSignal.timeout(20_000);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  stop.throwIfAborted();
  const scratch = await mkdtemp(join(tmpdir(), 'conductor-review-'));
  try {
    stop.throwIfAborted();
    const child = Bun.spawn(argv, { cwd,
      env: { SystemRoot: process.env.SystemRoot, TEMP: scratch, TMP: scratch, TMPDIR: scratch },
      stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', windowsHide: true });
    const native = Process.fromPid(child.pid);
    using subscription = addAbortListener(stop, () => { if (!native?.killTree()) child.kill('SIGKILL'); });
    const [exitCode, stdout, stderr] = await Promise.all([child.exited, collect(child.stdout, 30_000), collect(child.stderr, 30_000)]);
    stop.throwIfAborted();
    return { exitCode, output: [stdout, stderr].filter(Boolean).join('\n') };
  } finally { await rm(scratch, { recursive: true, force: true }); }
}
