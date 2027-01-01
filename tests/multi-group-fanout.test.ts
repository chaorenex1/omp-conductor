import { expect, test } from 'bun:test';
import { closeSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { saveBranch, settleStoppedBranch, stoppedBranchRequest } from '../src/workspace/branch-state.ts';
import { ledger, readLedger, recoverGroup } from '../src/workspace/checkpoints.ts';
import { verifyMount, type StoppedBranchProof } from '../src/workspace/mount-verification.ts';
import { mountWorkspace, nativeWorkspaceGroup, stoppedWorkspaceTail, type Workspace } from '../src/workspace/workspace.ts';
import { branchFixture } from './branch-fixture.ts';
import { within } from './discovery-fixture.ts';
import { rejectedOperation, waitForReleasedWriters } from './p2-recovery-fixture.ts';

const live = test.skipIf(process.env.OMP_CONDUCTOR_LIVE !== '1');
const file = 'src/x.txt';
const notes = 'notes.txt';

live('native writers stay in their own mounts; later forks and restarts use the correct branch image', async () => {
  const f = branchFixture(false);
  const { store, baseline, initial, root } = f;
  const draft = 'private';
  let lease = f.lease;
  let workspace: Workspace | undefined;
  const start = () => mountWorkspace(baseline, lease.runEpoch, {
    instance: crypto.randomUUID(), teamId: lease.goalId, onSpawn() {},
  });
  const seed = (groupId: string, kind: 'main' | 'branch') => store.mutate(board => {
    const head = board.workspace!.head!;
    (board.groups ??= []).push({ groupId, kind, name: groupId, fork: kind === 'branch' ? head : undefined,
      head, syncedRev: head, source: { head, branch: 'fixture' }, state: 'active', charterRev: 1, planRev: 1,
      mountGeneration: 1, workRev: 0, members: [] });
  }, lease);
  const content = (cwd: string, path: string) => readFileSync(join(cwd, path), 'utf8');
  try {
    seed('main', 'main');
    seed('early', 'branch');
    workspace = await start();
    const main = await recoverGroup(store, workspace, 'main');
    const early = await recoverGroup(store, workspace, 'early');
    expect(new Set([root, main.cwd, early.cwd]).size).toBe(3);
    const fd = openSync(join(early.cwd, file), 'r+');
    const released = Promise.withResolvers<{ groupId: string; generation: number }>();
    const detach = workspace.onWritersReleased!(event => {
      if (event.groupId === 'early') released.resolve(event);
    });
    try {
      try {
        writeFileSync(fd, draft);
        expect(await rejectedOperation(saveBranch(store, workspace, lease, 'early', 'Early', [file], 'busy')))
          .toMatchObject({ code: 'WRITERS_PENDING', evidence: { paths: [file] } });
        const writer = Bun.spawn([process.execPath, '-e', "require('node:fs').writeFileSync('notes.txt','coordinator result'); process.exit(7)"],
          { cwd: main.cwd, stdout: 'ignore', stderr: 'pipe' });
        expect(await writer.exited).toBe(7);
        await waitForReleasedWriters(workspace, 'main');
        expect(await saveBranch(store, workspace, lease, 'main', 'Coordinator', [notes], 'main-save'))
          .toMatchObject({ state: 'saved', paths: [notes] });
        seed('later', 'branch');
        const later = await recoverGroup(store, workspace, 'later');
        expect(new Set([root, main.cwd, early.cwd, later.cwd]).size).toBe(4);
        expect(content(later.cwd, notes)).toBe('coordinator result');
        expect(content(later.cwd, file)).toBe(initial);
        expect(content(early.cwd, notes)).toBe(initial);
        expect(content(early.cwd, file)).toBe(draft + initial.slice(draft.length));
      } finally { closeSync(fd); }
      const writers = await within(released.promise, 'early branch writer release');
      expect(writers).toEqual({ groupId: 'early', generation: 1 });
    } finally { detach(); }

    await workspace.close();
    workspace = undefined;
    const scope = store.view().workspace!.nativeScope;
    for (const id of ['main', 'early', 'later']) {
      const tail = stoppedWorkspaceTail(root, baseline.tree, nativeWorkspaceGroup(id, scope));
      const request = store.read((board, db) => stoppedBranchRequest(readLedger(board, db, id)!, tail), lease);
      const proof = await verifyMount<StoppedBranchProof>(request);
      expect(ledger(store, id, tx => settleStoppedBranch(tx, tail, proof), lease)).toBe(true);
    }
    store.releaseCoordinator(lease);
    lease = store.claimCoordinator('Restart');
    workspace = await start();
    const restored = await recoverGroup(store, workspace, 'early');
    const newer = await recoverGroup(store, workspace, 'later');
    expect(content(restored.cwd, file)).toBe(draft + initial.slice(draft.length));
    expect(content(restored.cwd, notes)).toBe(initial);
    expect(content(newer.cwd, file)).toBe(initial);
    expect(content(newer.cwd, notes)).toBe('coordinator result');
    expect(content(root, file)).toBe(initial);
    expect(content(root, notes)).toBe(initial);
  } finally {
    try { await workspace?.close(); }
    finally { f.close(); }
  }
}, 15_000);
