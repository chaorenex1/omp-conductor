import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from '../src/baseline/baseline-git.ts';
import { recoverGroup } from '../src/workspace/checkpoints.ts';
import { epochRecoveryStatus, reconcileEpoch } from '../src/storage/epoch-recovery.ts';
import { WorkspaceOwner } from '../src/host/dispatch.ts';
import { currentGoalFormat } from '../src/storage/control-db.ts';
import { openWorkspaceStore } from '../src/storage/workspace-store.ts';

const live = test.skipIf(process.platform !== 'win32' || process.arch !== 'x64' || process.env.OMP_CONDUCTOR_LIVE !== '1');

live.each(['local', 'isolated'] as const)('stopped %s mount requires exact approval before rebuilding its unconfirmed branch', async mode => {
  const root = mkdtempSync(join(tmpdir(), 'omp-p2-epoch-mount-'));
  const ws = openWorkspaceStore(root, mode);
  let owner: WorkspaceOwner | undefined;
  try {
    git(root, ['init', '--initial-branch=main']).check();
    writeFileSync(join(root, 'tracked.txt'), 'confirmed\n');
    git(root, ['add', 'tracked.txt']).check();
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'initial']).check();
    ws.start('Recover the confirmed branch');
    const child = Bun.spawnSync([process.execPath, '-e', `
      import { prepareBaseline } from ${JSON.stringify(import.meta.resolve('../src/baseline/baseline.ts'))};
      import { recoverGroup } from ${JSON.stringify(import.meta.resolve('../src/workspace/checkpoints.ts'))};
      import { WorkspaceOwner } from ${JSON.stringify(import.meta.resolve('../src/host/dispatch.ts'))};
      import { openWorkspaceStore } from ${JSON.stringify(import.meta.resolve('../src/storage/workspace-store.ts'))};
      import { writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      const root = ${JSON.stringify(root)};
      const store = openWorkspaceStore(root, ${JSON.stringify(mode)});
      const lease = store.claimCoordinator('departed');
      const base = prepareBaseline(root);
      store.setBaseline(base, lease);
      store.mutate(board => { board.groups = [{ groupId: 'team', name: 'Team', head: base.tree, workRev: 0,
        mountGeneration: 1, charterRev: 1, planRev: 1, source: { branch: 'main', head: base.tree }, syncedRev: base.tree,
        state: 'active', members: [] }]; }, lease);
      const owner = new WorkspaceOwner(store, root, lease, 'DraftLead', 'Main');
      const provider = await owner.ensureProvider();
      try {
        const view = await recoverGroup(store, provider, 'team');
        writeFileSync(join(view.cwd, 'tracked.txt'), 'unconfirmed\\n');
      } finally { await provider.close(); }
      // Leave the durable lease/provider identity behind, as after interruption.
      store.close();
    `]);
    if (child.exitCode !== 0) throw new Error(child.stderr.toString());
    const recovery = openWorkspaceStore(root, mode);
    try {
      const before = epochRecoveryStatus(recovery)!;
      const view = before.branches[0]!.view!;
      expect(before.provider).toMatchObject({ state: 'mounted', identity: expect.any(String), rootIdentity: expect.any(String) });
      expect(before.branches[0]!.tail?.generation).toBe(view.generation);
      expect(before.branches[0]!.tail?.id).not.toBe(before.branches[0]!.checkpointId);
      expect(before.discardApproval).toMatch(/^[a-f0-9]{64}$/);
      await expect(reconcileEpoch(recovery, async () => null, 'wrong-approval')).rejects.toThrow(/exact discard digest/);
      expect(recovery.view().workspace?.runEpoch).toBe(before.runEpoch);
      expect(recovery.read((_board, db) => db.query('SELECT format FROM goals').get())).toEqual({ format: currentGoalFormat });
      await expect(reconcileEpoch(recovery, async () => null, before.discardApproval)).resolves.toMatchObject({ state: 'rotated' });
      const next = recovery.claimCoordinator('successor');
      owner = new WorkspaceOwner(recovery, root, next, 'RecoveryLead', 'Main');
      const mounted = await recoverGroup(recovery, await owner.ensureProvider(), 'team');
      expect(mounted.rootIdentity).not.toBe(view.rootIdentity);
      expect(recovery.view().groups?.[0]?.mountGeneration).toBe(view.generation + 1);
      expect(readFileSync(join(mounted.cwd, 'tracked.txt'), 'utf8')).toBe('confirmed\n');
      expect(readFileSync(join(root, 'tracked.txt'), 'utf8')).toBe('confirmed\n');
    } finally {
      try { await owner?.provider?.close(); } finally { recovery.close(); }
    }
  } finally {
    ws.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 12_000);
