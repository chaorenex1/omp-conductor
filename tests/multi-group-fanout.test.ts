import { expect, test } from 'bun:test';
import { closeSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { syncConsumers, syncStatus } from '../src/collaboration/sync.ts';
import { WorkspaceOwner } from '../src/host/dispatch.ts';
import { createPlanGroup } from '../src/planning/plan.ts';
import { reconcileRealInputs } from '../src/publication/external-input.ts';
import { realInputs } from '../src/storage/input-history.ts';
import { openWorkspaceStore } from '../src/storage/workspace-store.ts';
import { recoverGroup } from '../src/workspace/checkpoints.ts';
import { acquireBranchSlot, branchWakeVersion } from '../src/workspace/operation-queue.ts';
import { within } from './discovery-fixture.ts';
import { pathIndexRepository } from './path-index-fixture.ts';
import { posixP2 } from './p2-recovery-fixture.ts';

const live = test.skipIf(process.env.OMP_CONDUCTOR_LIVE !== '1' ||
  (!posixP2 && (process.platform !== 'win32' || process.arch !== 'x64')));
const mode = process.env.OMP_CONDUCTOR_TEST_MODE === 'local' ? 'local' : 'isolated';

live('overlapping fanout requests install independently and suspended groups catch up on native writer release', async () => {
  const x = 'src/x.txt', y = 'other.txt';
  const original = 'before the shared edit\n';
  const incoming = 'latest external input\n', second = 'simultaneous other input\n';
  using repo = pathIndexRepository({ [x]: original, [y]: original });
  const { root } = repo;
  const store = openWorkspaceStore(root, mode);
  let owner: WorkspaceOwner | undefined;
  const ctx = { getAsyncJobSnapshot: () => null } as unknown as ExtensionContext;
  try {
    store.start('Verify shared input fanout on mounted branch roots');
    const lease = store.claimCoordinator('fanout');
    const baseline = prepareBaseline(root);
    store.setBaseline(baseline, lease);
    const heldSwitch = 'HeldSwitch', free = 'Free', writerOne = 'WriterOne', writerTwo = 'WriterTwo';
    const groupIds = [heldSwitch, free, writerOne, writerTwo];
    store.mutate(board => { for (const group of groupIds) createPlanGroup(board, group); }, lease);
    await reconcileRealInputs(store, { lease });
    owner = new WorkspaceOwner(store, root, lease, 'FanoutLead', 'Main');
    const workspace = await owner.ensureProvider();
    const views = new Map<string, string>();
    for (const group of groupIds) views.set(group, (await recoverGroup(store, workspace, group)).cwd);
    expect(new Set(views.values()).size).toBe(groupIds.length);
    const disk = (group: string, path: string) => readFileSync(join(views.get(group)!, path), 'utf8');
    async function installed(group: string, head: string) {
      const done = Promise.withResolvers<void>();
      const check = () => {
        const branch = store.view().groups!.find(row => row.groupId === group);
        if (branch?.head === head && branch.syncedRev === head) done.resolve();
      };
      const detach = store.watchSignals(check);
      try {
        check();
        await within(done.promise, `installed ${group}`);
      } finally { detach(); }
    }

    const handles = new Map<string, number>();
    function release(group: string) {
      const fd = handles.get(group)!;
      handles.delete(group);
      closeSync(fd);
    }
    try {
      for (const group of [writerOne, writerTwo]) handles.set(group, openSync(join(views.get(group)!, x), 'r+'));
      const before = await workspace.status();
      for (const group of handles.keys()) expect(before.views[group]!.writableHandles).toBeGreaterThan(0);
      repo.write(x, incoming);
      repo.write(y, second);
      const scans = await Promise.all([
        reconcileRealInputs(store, { lease, paths: [x] }),
        reconcileRealInputs(store, { lease, paths: [x, y] }),
      ]);
      for (const { scanStats } of scans) expect(scanStats).toMatchObject({ filesHashed: 2,
        bytesHashed: Buffer.byteLength(incoming) + Buffer.byteLength(second), objectsWritten: 2 });
      const target = store.view().workspace!.head!;
      expect(store.read((board, db) => realInputs(db, board).map(step => step.files.map(file => file.path).sort())))
        .toEqual([[y, x]]);

      // Simulate a stale synchronized label without changing the confirmed checkpoint.
      store.mutate(board => { board.groups!.find(group => group.groupId === free)!.syncedRev = target; }, lease);
      expect(syncStatus(store, free, lease)).toMatchObject({ status: 'pending', appliedRev: baseline.tree });
      const reached = Promise.withResolvers<void>(), proceed = Promise.withResolvers<void>();
      const switchView = workspace.switchView!.bind(workspace);
      workspace.switchView = async (group, ...args) => {
        if (group === heldSwitch) {
          reached.resolve();
          await proceed.promise;
        }
        return switchView(group, ...args);
      };
      const first = syncConsumers(store, workspace, { lease, groups: new Set([heldSwitch, ...handles.keys()]) });
      let overlapping: Promise<void> | undefined;
      try {
        await within(Promise.race([reached.promise, first.then(() => { throw new Error('Expected a native switch.'); })]),
          'first branch switch');
        overlapping = syncConsumers(store, workspace, { lease, groups: new Set([heldSwitch, free]) });
        await within(Promise.race([installed(free, target), overlapping.then(() => {
          throw new Error('Overlapping fanout returned before the held switch.');
        })]), 'independent switch before the held switch');
        expect(disk(free, x)).toBe(incoming);
        expect(disk(free, y)).toBe(second);
        expect(disk(heldSwitch, x)).toBe(original);
      } finally {
        proceed.resolve();
        await Promise.allSettled([first, overlapping]);
        workspace.switchView = switchView;
      }
      await first;
      await overlapping;
      expect(disk(heldSwitch, x)).toBe(incoming);
      expect((await workspace.status()).views[heldSwitch]!.seq).toBe(before.views[heldSwitch]!.seq + 1);
      const wakeVersion = (group: string) => store.read((board, db) => branchWakeVersion(board, db, group), lease);
      for (const group of handles.keys()) {
        const after = wakeVersion(group);
        expect(syncStatus(store, group, lease)).toMatchObject({ status: 'pending', reason: 'BUSY', targetRev: target,
          wakeOn: { type: 'branch-available', groupId: group, after } });
        expect(disk(group, x)).toBe(original);
      }
      // The comparator's own release is already accounted for, but later
      // work releasing the branch must still produce a new wake.
      const afterBusy = wakeVersion(writerOne);
      const releaseSlot = await acquireBranchSlot(store, writerOne, { lease });
      if (!releaseSlot) throw new Error('The pending sync did not release its branch slot.');
      releaseSlot();
      expect(wakeVersion(writerOne)).toBeGreaterThan(afterBusy);

      const observed = Promise.withResolvers<void>();
      const notices: string[] = [];
      let notice = Promise.withResolvers<void>();
      owner.observe(ctx, undefined, () => observed.resolve(), text => {
        if (!text.startsWith('文件有变化：')) return;
        notices.push(text);
        notice.resolve();
      });
      await within(observed.promise, 'owner observing branch availability');
      const watcher = owner.subscribeRealInputs();
      await watcher.flush();
      release(writerOne);
      await installed(writerOne, target);
      expect(disk(writerOne, x)).toBe(incoming);
      expect(disk(writerTwo, x)).toBe(original);
      expect(syncStatus(store, writerTwo, lease)).toMatchObject({ status: 'pending', reason: 'BUSY' });
      release(writerTwo);
      await installed(writerTwo, target);
      for (const group of groupIds) expect(disk(group, y)).toBe(second);
      expect(store.view().workspace!.head).toBe(target);

      const external = 'this content is not part of a notice\n';
      repo.write(x, external);
      await within(notice.promise, 'confirmed external path notice');
      const next = store.view().workspace!.head!;
      expect(next).not.toBe(target);
      await Promise.all(groupIds.map(group => installed(group, next)));
      expect(notices).toEqual([`文件有变化：${x}`]);
      for (const group of groupIds) expect(disk(group, x)).toBe(external);
      // A new verified path is a delivery barrier for the preceding identical save.
      notice = Promise.withResolvers<void>();
      repo.write(x, external);
      repo.write(y, 'one more real edit\n');
      await within(notice.promise, 'path notice following an identical save');
      await watcher.flush();
      expect(notices).toEqual([`文件有变化：${x}`, `文件有变化：${y}`]);
      repo.checkGit();
    } finally { for (const group of handles.keys()) release(group); }
  } finally {
    try { await owner?.drain(ctx); }
    finally { store.close(); }
  }
}, 25_000);
